import { notifyOwnerNewUser } from "./services/owner-notices.ts";
import { Router } from "express";
import type { Pool } from "pg";
import {
  registerSchema,
  loginSchema,
  profileSchema,
  passwordChangeSchema,
} from "../../../packages/contracts/src/index.ts";
import { transaction } from "./db.ts";
import {
  actor,
  handler,
  parse,
  setSessionCookie,
  clearSessionCookie,
} from "./http.ts";
import { audit } from "./services/audit.ts";
import {
  createSession,
  sessionLifetimeDays,
  passwordHash,
  passwordMatches,
  tokenHash,
  authLimiter,
} from "./services/auth.ts";
import { userDTO } from "./repositories/models.ts";
import { HttpError } from "./errors.ts";
import { randomUUID } from "node:crypto";
import { emitNotification } from "./services/notifications.ts";
import { currentActor } from "./policies/access.ts";
import { accountPhoneAliases, pickPhoneLogin } from "../../../packages/contracts/src/account-phone.ts";
import { assertPhoneAvailable, phoneForAccountWrite } from "./services/phone-identity.ts";
import { recordDeviceLogin, requestDevice } from "./services/user-device-activity.ts";
import { clearVisitorDeviceCookie, publicVisitorUser, visitorAccountStatus } from "./routes-visitor-entry.ts";

function installedAppRequest(req: Parameters<typeof requestDevice>[0]): boolean {
  const device = requestDevice(req);
  return [undefined, "same-origin"].includes(req.get("Sec-Fetch-Site")) &&
    (device === "iphone_app" || device === "android_app");
}

export function authRoutes(pool: Pool, secure: boolean): Router {
  const router = Router();
  const limitAuth = authLimiter();
  router.get(
    "/auth/session",
    handler(async (req, res) => {
      // Keep an active market visitor logged in, including across PWA launches.
      // Employees retain the existing, separately enforced login policy.
      if (req.auth?.visitorOnly) {
        await pool.query(
          "UPDATE sessions SET expires_at=now()+interval '365 days' " +
          "WHERE token_hash=$1 AND visitor_only AND expires_at>now()",
          [req.auth.tokenHash],
        );
        const token=(req.headers.cookie??"").split(";").map(v=>v.trim())
          .find(v=>v.startsWith("tijara_session="))?.slice("tijara_session=".length);
        if (token) setSessionCookie(res,token,secure,true);
      }
      // Refresh an active employee/owner session near expiry, not as a new
      // login. A deployment or an ordinary reload must not age out an active
      // account. Never revive a session that expired or was explicitly revoked.
      if (req.auth && !req.auth.visitorOnly && !req.auth.user.suspended &&
          !req.auth.user.archived && [undefined, "same-origin"].includes(req.get("Sec-Fetch-Site"))) {
        const token = (req.headers.cookie ?? "").split(";").map(v => v.trim())
          .find(v => v.startsWith("tijara_session="))?.slice("tijara_session=".length);
        if (token) {
          // Keep DB and cookie expiry aligned. A transient renewal failure is
          // not a logout: the current authenticated response remains usable.
          const renewed = await pool.query<{ installed_app: boolean }>(
            "UPDATE sessions SET expires_at=now()+ " +
            "(CASE WHEN installed_app THEN $3::int ELSE $4::int END)*interval '1 day' " +
            "WHERE token_hash=$1 AND NOT visitor_only AND expires_at>now() " +
            "AND (NOT installed_app OR $2::boolean) " +
            "AND expires_at<=now()+interval '7 days' " +
            "AND EXISTS (SELECT 1 FROM users WHERE id=sessions.user_id AND NOT archived AND NOT suspended) " +
            "RETURNING installed_app",
            [req.auth.tokenHash, installedAppRequest(req), sessionLifetimeDays(false, true), sessionLifetimeDays()],
          ).catch(() => null);
          if (renewed?.rowCount === 1)
            setSessionCookie(res, token, secure, false, renewed.rows[0].installed_app);
        }
      }
      res.setHeader("Cache-Control","no-store");
      res.json({ user: req.auth?.visitorOnly && req.auth.user ? publicVisitorUser(req.auth.user) : (req.auth?.user ?? null), csrf: req.auth?.csrf ?? null, visitorOnly: Boolean(req.auth?.visitorOnly) });
    }),
  );
  router.post(
    "/auth/register",
    handler(async (req, res) => {
      limitAuth(`register:${req.ip}`, 100);
      const input = parse(registerSchema, req.body),
        phone = phoneForAccountWrite(input.phone),
        hash = await passwordHash(input.password);
      const result = await transaction(pool, async (client) => {
        await assertPhoneAvailable(client, phone);
        const inserted = await client.query(
          "INSERT INTO users(name,display_name,email,phone,phone_login_key,image,password_hash) VALUES($1,$2,$3,$4,NULLIF($4,''),$5,$6) RETURNING *",
          [
            input.name,
            input.displayName,
            input.email,
            phone,
            input.image,
            hash,
          ],
        );
        const user = userDTO(inserted.rows[0]);
        await audit(client, user, "user.register", "user", user.id, null, user);
          await notifyOwnerNewUser(client, user.id, user.displayName);
        if (req.auth)
          await client.query("DELETE FROM sessions WHERE token_hash=$1", [
            req.auth.tokenHash,
          ]);
        return { user, ...(await createSession(client, user.id)) };
      });
      // Observability must never prevent a successful registration.
      await recordDeviceLogin(pool, req, result.user.id).catch(() => {});
      setSessionCookie(res, result.token, secure);
      res.status(201).json({ user: result.user, csrf: result.csrf });
    }),
  );
  router.post(
    "/auth/login",
    handler(async (req, res) => {
      limitAuth(`login:${req.ip}`);
      const input = parse(loginSchema, req.body);
      const found = await pool.query(
        input.phone
          ? "SELECT * FROM users WHERE phone_login_key=ANY($1::text[]) LIMIT 3"
          : "SELECT * FROM users WHERE email=$1",
        [input.phone ? accountPhoneAliases(input.phone) : input.email],
      );
      const row = input.phone ? pickPhoneLogin(found.rows, input.phone) : found.rows[0];
      // Unknown accounts perform the same asynchronous derivation to reduce enumeration timing.
      const matches = await passwordMatches(
        input.password,
        row?.password_hash ?? `scrypt:${"0".repeat(32)}:${"0".repeat(128)}`,
      );
      if (!row || row.archived || !matches) {
        limitAuth(`login-account:${input.phone ?? input.email}`, 10);
        throw new HttpError(
          401,
          "invalid_login",
          "رقم الهاتف أو البريد أو كلمة المرور غير صحيحة",
        );
      }
      // Starter 1234 is disabled as soon as this visitor participates.
      // An established visitor uses the trusted device or an owner-issued credential.
      const starter=await pool.query(
        "SELECT default_password_active FROM visitor_phone_accounts WHERE user_id=$1",
        [row.id]);
      if(starter.rows[0]?.default_password_active){
        const status=await visitorAccountStatus(pool,row);
        if(status.hardProtected || status.hasActivity)
          throw new HttpError(401,"visitor_password_unavailable",
            "هذا الحساب أصبح له نشاط. ادخل من جهازك السابق أو اطلب توثيق الحساب");
      }
      const result = await transaction(pool, async (client) => {
        const locked = await client.query(
          "SELECT * FROM users WHERE id=$1 FOR SHARE",
          [row.id],
        );
        if (
          locked.rows[0].archived || locked.rows[0].suspended ||
          locked.rows[0].password_hash !== row.password_hash
        )
          throw new HttpError(
            401,
            "invalid_login",
            "رقم الهاتف أو البريد أو كلمة المرور غير صحيحة",
          );
        const user = userDTO(locked.rows[0]);
        await audit(client, user, "auth.login", "user", user.id, null, null);
        if (req.auth)
          await client.query("DELETE FROM sessions WHERE token_hash=$1", [
            req.auth.tokenHash,
          ]);
        const visitorOnly=Boolean(starter.rows[0]?.default_password_active);
        // Only a fresh authenticated password sign-in can opt this session
        // into the longer lifetime; a request hint cannot upgrade existing cookies.
        const installedApp=!visitorOnly && installedAppRequest(req);
        const session=await createSession(client,user.id,visitorOnly,installedApp);
        return { user, ...session, visitorOnly, installedApp };
      });
      // The login event is distinct from subsequent presence heartbeats.
      await recordDeviceLogin(pool, req, result.user.id).catch(() => {});
      setSessionCookie(res, result.token, secure, result.visitorOnly, result.installedApp);
      res.json({ user: result.visitorOnly ? publicVisitorUser(result.user) : result.user, csrf: result.csrf, visitorOnly: result.visitorOnly });
    }),
  );
  // The token is transmitted in a same-origin JSON POST body, never a URL
  // query/path that could be saved in access logs or sent as a referrer.
  // Exactly one claim wins under concurrent redemption.
  router.post("/auth/login-link/redeem",handler(async (req,res) => {
    limitAuth(`link-redeem:${req.ip}`, 15);
    const token = req.body?.token;
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token))
      throw new HttpError(400,"invalid_link","رابط الدخول غير صالح أو انتهت صلاحيته");
    const result = await transaction(pool,async client => {
      const claimed = await client.query(`
        DELETE FROM user_login_links
        WHERE token_hash=$1 AND expires_at>clock_timestamp()
        RETURNING user_id`,[tokenHash(token)]);
      if (!claimed.rowCount)
        throw new HttpError(401,"invalid_link","رابط الدخول مستخدم أو منتهي الصلاحية");
      const target = await client.query("SELECT * FROM users WHERE id=$1 FOR SHARE",
        [claimed.rows[0].user_id]);
      if (!target.rowCount || target.rows[0].archived)
        throw new HttpError(401,"invalid_link","هذا الحساب غير متاح");
      const user = userDTO(target.rows[0]);
      if (req.auth) await client.query(
        "DELETE FROM sessions WHERE token_hash=$1",[req.auth.tokenHash]);
      const session = await createSession(client,user.id);
      await audit(client,user,"auth.loginLinkRedeem","user",user.id,null,null);
      return {user,...session};
    });
    await recordDeviceLogin(pool,req,result.user.id).catch(()=>{});
    setSessionCookie(res,result.token,secure);
    res.setHeader("Cache-Control","no-store");
    res.json({user:result.user,csrf:result.csrf});
  }));
  router.post(
    "/auth/logout",
    handler(async (req, res) => {
      const user = actor(req);
      await transaction(pool, async (client) => {
        await client.query("DELETE FROM web_push_subscriptions WHERE session_hash=$1", [req.auth!.tokenHash]);
        await client.query("DELETE FROM sessions WHERE token_hash=$1", [
          req.auth!.tokenHash,
        ]);
        await audit(client, user, "auth.logout", "user", user.id, null, null);
      });
      clearSessionCookie(res, secure);
      clearVisitorDeviceCookie(res, secure);
      res.json({ ok: true });
    }),
  );
  router.patch(
    "/profile",
    handler(async (req, res) => {
      const input = parse(profileSchema, req.body);
      const user = await transaction(pool, async (client) => {
        const before = await currentActor(client, actor(req));
        if(input.image.startsWith("/api/media/")){
          const assetId=input.image.split("/")[3];
          const owned=await client.query("SELECT 1 FROM media_assets WHERE id=$1 AND purpose='avatar' AND uploaded_by=$2 FOR SHARE",[assetId,before.id]);
          if(!owned.rowCount)throw new HttpError(403,"invalid_image","هذه الصورة لا تخص حسابك");
        }
        if (!input.phone && !input.email)
          throw new HttpError(400, "missing_login_identity", "أدخل رقم هاتف أو بريدًا إلكترونيًا");
        const phone = input.phone === before.phone ? before.phone : phoneForAccountWrite(input.phone);
        if (phone !== before.phone)
          await assertPhoneAvailable(client, phone, before.id);
        const updated = await client.query(
          "UPDATE users SET name=$1,display_name=$2,email=$3,phone=$4,image=$5,phone_login_key=CASE WHEN phone<>$4 THEN $7 ELSE phone_login_key END,phone_verified_at=CASE WHEN phone<>$4 THEN NULL ELSE phone_verified_at END,category=COALESCE($8,category) WHERE id=$6 RETURNING *",
          [
            input.name,
            input.displayName,
            input.email,
            phone,
            input.image,
            before.id,
            phone || null,
            input.category ?? null,
          ],
        );
        const after = userDTO(updated.rows[0]);
        await audit(
          client,
          before,
          "user.profile",
          "user",
          before.id,
          before,
          after,
        );
        return after;
      });
      res.json({ user });
    }),
  );
  router.post(
    "/auth/password",
    handler(async (req, res) => {
      const user = actor(req),
        input = parse(passwordChangeSchema, req.body);
      const result = await pool.query(
        "SELECT password_hash FROM users WHERE id=$1",
        [user.id],
      );
      const previousHash = result.rows[0]?.password_hash;
      if (!previousHash)
        throw new HttpError(401, "unauthenticated", "الحساب غير متاح");
      const hash = await passwordHash(input.newPassword);
      await transaction(pool, async (client) => {
        const current = await currentActor(client, user);
        const updated = await client.query(
          "UPDATE users SET password_hash=$1 WHERE id=$2 AND password_hash=$3 RETURNING id",
          [hash, user.id, previousHash],
        );
        if (!updated.rowCount)
          throw new HttpError(
            409,
            "conflict",
            "تغيرت كلمة المرور، أعد المحاولة",
          );
        await client.query("UPDATE visitor_phone_accounts SET default_password_active=false WHERE user_id=$1",[user.id]);
        await client.query("DELETE FROM user_login_links WHERE user_id=$1",[user.id]);
        await client.query(
          "DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2",
          [user.id, req.auth!.tokenHash],
        );
        await audit(
          client,
          current,
          "auth.password",
          "user",
          user.id,
          null,
          null,
        );
        await emitNotification(client, {
          code: "AUTH_PASSWORD_CHANGED",
          companyId: null,
          subjectUserId: user.id,
          subjectKey: `user:${user.id}`,
          eventKey: `password:${randomUUID()}`,
          message:
            "تم تغيير كلمة مرور حسابك. إذا لم تُجرِ هذا التغيير، راجع أمان حسابك فورًا.",
          href: "/profile",
        });
      });
      res.json({ ok: true });
    }),
  );
  return router;
}
