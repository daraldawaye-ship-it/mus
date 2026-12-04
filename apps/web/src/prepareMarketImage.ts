import { medicineImageMaxBytes } from "../../../packages/contracts/src/medicine-image-limits.ts";

const MAX_INPUT_BYTES=12*1024*1024;
const DATA_PREFIX="data:image/webp;base64,";
type PictureProfile="medicine"|"card"|"prescription"|"agent-catalog";

/** GIF (including .gif files without a MIME label) becomes one still WebP.
 * createImageBitmap reads the default/first animation frame; canvas strips metadata.
 * Only the encoded result is uploaded. The source file never enters storage.
 */
export async function prepareMarketImage(file:File,profile:PictureProfile="medicine"){
  const gif=file.type.toLowerCase()==="image/gif" || /\.gif$/i.test(file.name);
  if((!file.type.startsWith("image/")&&!gif)||file.size>MAX_INPUT_BYTES||file.size===0)
    throw Error("اختر صورة أو GIF لا يزيد حجم ملفها قبل الضغط عن 12 ميجابايت");
  const image=await createImageBitmap(file);
  try{
    if(image.width<1||image.height<1||image.width*image.height>30_000_000)
      throw Error("أبعاد الصورة غير مدعومة");
    const medicine = profile === "medicine";
    if (medicine && file.type === "image/webp" && file.size <= medicineImageMaxBytes &&
        image.width <= 1200 && image.height <= 1200) {
      // Preserve compliant bytes. The server validates the WebP and strips metadata when necessary.
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(Error("تعذرت قراءة الصورة"));
        reader.readAsDataURL(file);
      });
      return { dataUrl, bytes: file.size, width: image.width, height: image.height };
    }
    const canvas=document.createElement("canvas");
    const ctx=canvas.getContext("2d");
    if(!ctx)throw Error("المتصفح لا يدعم تجهيز الصور");
    const catalog=profile==="agent-catalog";
    const maximum = medicine ? medicineImageMaxBytes : (catalog ? 450 : 200) * 1024;
    const preferred = medicine ? maximum : (catalog ? 350 : 150) * 1024;
    const size = medicine ? Math.min(1200, Math.max(image.width, image.height)) : catalog ? 2100 : 1200;
    const scales = medicine ? [1, 0.85, 0.7, 0.55, 0.42, 0.3, 0.2, 0.12, 0.08] : [1, 0.85, 0.7, 0.5];
    const qualities = medicine ? [0.85, 0.72, 0.6] : [0.85, 0.8, 0.72, 0.62, 0.5, 0.38, 0.28];
    for(const ratio of scales){
      const scale=Math.min(1,size*ratio/Math.max(image.width,image.height));
      canvas.width=Math.max(1,Math.round(image.width*scale));
      canvas.height=Math.max(1,Math.round(image.height*scale));
      ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality="high";
      ctx.drawImage(image,0,0,canvas.width,canvas.height);
      let fallback:{dataUrl:string;bytes:number}|null=null;
      for(const quality of qualities){
        const dataUrl=canvas.toDataURL("image/webp",quality);
        if(!dataUrl.startsWith(DATA_PREFIX))throw Error("هذا المتصفح لا يدعم حفظ صور WebP");
        const encoded=dataUrl.slice(DATA_PREFIX.length);
        const bytes=encoded.length*3/4-(encoded.endsWith("==")?2:encoded.endsWith("=")?1:0);
        if(bytes<=preferred)return {dataUrl,bytes,width:canvas.width,height:canvas.height};
        if(bytes<=maximum&&!fallback)fallback={dataUrl,bytes};
      }
      if(fallback)return {...fallback,width:canvas.width,height:canvas.height};
    }
    throw Error(`تعذر ضغط الصورة إلى ${medicine ? medicineImageMaxBytes/1000 : maximum/1024} كيلوبايت؛ اختر صورة بخلفية أبسط`);
  } finally {image.close();}
}
