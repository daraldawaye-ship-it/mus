export function marketBrowserCode(id:string):string{ return "MKT-"+id.padStart(6,"0"); }
export function marketBrowserName(label?:string|null,browser?:string|null,os?:string|null):string{
  return label?.trim()||[browser,os].filter(Boolean).join(" · ")||"متصفح غير معروف";
}
