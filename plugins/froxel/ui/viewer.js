// The local Froxel export is a single indexed mesh with a PNG palette.
window.froxelViewer = function (canvas) {
  const gl = canvas.getContext("webgl2", { antialias: true });
  if (!gl) throw new Error("WebGL 2 unavailable");
  const program = gl.createProgram();
  function shader(type, code) {
    const s = gl.createShader(type);
    gl.shaderSource(s, "#version 300 es\n" + code);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    gl.attachShader(program, s);
  }
  shader(gl.VERTEX_SHADER, `
    in vec3 position, normal;
    in vec2 uv;
    out vec2 tex;
    out float shade;
    uniform vec3 center;
    uniform vec2 scale, angle;
    void main(){
      vec3 p = position-center;
      vec2 a=vec2(cos(angle.x),sin(angle.x)), b=vec2(cos(angle.y),sin(angle.y));
      vec2 yz=vec2(p.y,dot(p.xz,vec2(-a.y,a.x)));
      gl_Position=vec4(vec2(dot(a,p.xz),dot(yz,vec2(b.x,-b.y)))*scale,-dot(yz,b.yx)*min(scale.x,scale.y)*0.25,1.);
      tex=uv;
      shade=0.70+0.30*dot(normal,normalize(vec3(-.45,1.,.55)));
    }`);
  shader(gl.FRAGMENT_SHADER, `
    precision highp float;
    in vec2 tex;
    in float shade;
    uniform sampler2D palette;
    out vec4 color;
    void main(){color=texture(palette,tex); color.rgb*=shade;}`);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  gl.enable(gl.DEPTH_TEST);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER])
    gl.texParameteri(gl.TEXTURE_2D, filter, gl.NEAREST);
  const buffers = ["position","normal","uv"].map((key,i) => {
    const attr = gl.getAttribLocation(program,key);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
    gl.enableVertexAttribArray(attr);
    gl.vertexAttribPointer(attr,i === 2 ? 2 : 3,gl.FLOAT,false,0,0);
    return buffer;
  });
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,gl.createBuffer());
  const uniform = key => gl.getUniformLocation(program,key);
  let count=0, size=1, yaw, pitch, zoom, dragging;
  function draw(){
    const w=canvas.width, h=canvas.height;
    gl.viewport(0,0,w,h);
    gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    const scale=1.45*zoom*Math.min(w,h)/size;
    gl.uniform2f(uniform("scale"),scale/w,scale/h);
    gl.uniform2f(uniform("angle"),yaw,pitch);
    if(count) gl.drawElements(gl.TRIANGLES,count,gl.UNSIGNED_INT,0);
  }
  function reset(){ yaw=.68; pitch=.43; zoom=1; draw(); }
  reset();
  new ResizeObserver(() => {
    canvas.width=Math.max(1,canvas.clientWidth*devicePixelRatio);
    canvas.height=Math.max(1,canvas.clientHeight*devicePixelRatio);
    draw();
  }).observe(canvas);
  function rotate(x,y){
    yaw+=x;
    pitch=Math.max(-1.56,Math.min(1.56,pitch+y));
    draw();
  }
  canvas.onpointerdown=e=>{canvas.setPointerCapture(e.pointerId); dragging=e;};
  canvas.onlostpointercapture=()=>{dragging=null;};
  canvas.onpointermove=e=>{
    if(!dragging) return;
    rotate((e.clientX-dragging.clientX)*.012,(e.clientY-dragging.clientY)*.012);
    dragging=e;
  };
  canvas.onwheel=e=>{e.preventDefault();zoom=Math.max(.4,Math.min(3,zoom*Math.exp(-e.deltaY*.001)));draw();};
  canvas.onkeydown=e=>{
    const step={ArrowUp:[0,-.15],ArrowDown:[0,.15],ArrowLeft:[-.15,0],ArrowRight:[.15,0]}[e.key];
    if(step){e.preventDefault();rotate(...step);}
  };
  return {reset, async load(encoded){
    const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
    const end=20+new DataView(bytes.buffer).getUint32(12,true);
    const doc=JSON.parse(new TextDecoder().decode(bytes.subarray(20,end)));
    function view(index){
      const v=doc.bufferViews[index], start=end+8+(v.byteOffset||0);
      return bytes.subarray(start,start+v.byteLength);
    }
    const mesh=doc.meshes[0].primitives[0];
    const pos=doc.accessors[mesh.attributes.POSITION];
    const image=await createImageBitmap(new Blob([view(doc.images[0].bufferView)],{type:"image/png"}));
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image);
    image.close();
    ["POSITION","NORMAL","TEXCOORD_0"].forEach((key,i)=>{
      gl.bindBuffer(gl.ARRAY_BUFFER,buffers[i]);
      gl.bufferData(gl.ARRAY_BUFFER,view(doc.accessors[mesh.attributes[key]].bufferView),gl.STATIC_DRAW);
    });
    const indices=doc.accessors[mesh.indices];
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,view(indices.bufferView),gl.STATIC_DRAW);
    count=indices.count;
    size=Math.max(...pos.max.map((v,i)=>v-pos.min[i]));
    gl.uniform3fv(uniform("center"),pos.max.map((v,i)=>(v+pos.min[i])/2));
    draw();
  }};
};
