export const legalPhotoTarget=200*1024;
export const legalPhotoPreferredLimit=500*1024;
const printEdge=2800;
const imageFile=/\.(jpe?g|png|webp)$/i;
const imageMime=/^image\/(jpeg|png|webp)$/i;

function encode(canvas:HTMLCanvasElement,mime:string,quality:number) {
  return new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,mime,quality));
}

/** Compress only the upload copy, in color, without cropping or upscaling. */
export async function prepareLegalIntakePhoto(file:File,keepOriginal:boolean):Promise<File>{
  if(keepOriginal||file.size<=legalPhotoTarget||file.type==="application/pdf"||/\.pdf$/i.test(file.name)||
    !(imageMime.test(file.type)||imageFile.test(file.name)))return file;
  let bitmap:ImageBitmap|undefined,canvas:HTMLCanvasElement|undefined;
  try {
    bitmap=await createImageBitmap(file,{imageOrientation:"from-image"});
    const scale=Math.min(1,printEdge/Math.max(bitmap.width,bitmap.height));
    canvas=document.createElement("canvas");
    canvas.width=Math.max(1,Math.round(bitmap.width*scale));
    canvas.height=Math.max(1,Math.round(bitmap.height*scale));
    const context=canvas.getContext("2d",{alpha:false});
    if(!context)return file;
    context.fillStyle="#fff";
    context.fillRect(0,0,canvas.width,canvas.height);
    context.imageSmoothingQuality="high";
    context.drawImage(bitmap,0,0,canvas.width,canvas.height);
    bitmap.close();bitmap=undefined;
    let smallest:Blob|undefined,preferred:Blob|undefined;
    const firstWebp=await encode(canvas,"image/webp",.90);
    const mime=firstWebp?.type==="image/webp"?"image/webp":"image/jpeg";
    for(const quality of [.90,.85,.80,.76]){
      const candidate=quality===.90&&mime==="image/webp"?firstWebp:await encode(canvas,mime,quality);
      if(!candidate||candidate.type!==mime||candidate.size===0||candidate.size>=file.size)continue;
      if(candidate.size<=legalPhotoTarget){preferred=candidate;break;}
      if(candidate.size<=legalPhotoPreferredLimit&&!preferred)preferred=candidate;
      if(!smallest||candidate.size<smallest.size)smallest=candidate;
    }
    const result=preferred??smallest;
    if(!result||result.size>=0.95*file.size)return file;
    const stem=file.name.replace(/\.[^.]+$/u,"").slice(0,235);
    return new File([result],(stem||"صورة المستند")+(result.type==="image/webp"?".webp":".jpg"),{type:result.type,lastModified:file.lastModified});
  }catch{
    return file; // Some mobile image decoders cannot decode their own camera format.
  }finally{
    bitmap?.close();
    if(canvas){canvas.width=0;canvas.height=0;}
  }
}
