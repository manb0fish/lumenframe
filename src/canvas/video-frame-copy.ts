// Hardware VideoFrames into a canvas WebGPU can copy from.

/** VideoFrame to RGBA8 without color conversion by the browser (nonlinear RGB of the stream), drawn through WebGL. */
export class VideoFrameCopy {
  private gl: WebGL2RenderingContext | null = null;
  private canvas!: OffscreenCanvas;
  private tex: WebGLTexture | null = null;

  draw(f: VideoFrame, w: number, h: number): OffscreenCanvas {
    if (!this.gl) this.setUp(w, h);
    const gl = this.gl!;
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, f);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return this.canvas;
  }

  /** At the end (render-lean): lets the WebGL context and its canvas go at once. */
  close() {
    if (!this.gl) return;
    if (this.tex) { this.gl.deleteTexture(this.tex); this.tex = null; }
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
    this.gl = null;
    this.canvas.width = this.canvas.height = 0;
  }

  private setUp(w: number, h: number) {
    this.canvas = new OffscreenCanvas(w, h);
    const gl = this.gl = this.canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, desynchronized: false })!;
    const sh = (type: number, src: string) => { const s = gl.createShader(type)!; gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, "#version 300 es\nvoid main(){vec2 p=vec2(gl_VertexID&1,gl_VertexID>>1)*4.-1.;gl_Position=vec4(p,0,1);}"));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, "#version 300 es\nprecision highp float;uniform sampler2D t;out vec4 o;void main(){ivec2 s=textureSize(t,0);o=texelFetch(t,ivec2(gl_FragCoord.x,float(s.y)-gl_FragCoord.y),0);}"));
    gl.linkProgram(p);
    gl.useProgram(p);
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  }
}
