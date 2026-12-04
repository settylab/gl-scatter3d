'use strict'

var isAllBlank      = require('is-string-blank')
var createBuffer    = require('gl-buffer')
var createVAO       = require('gl-vao')
var pool            = require('typedarray-pool')
var mat4mult        = require('gl-mat4/multiply')
var shaders         = require('./lib/shaders')
var createShaderWrapper = require('gl-shader')
var getGlyph        = require('./lib/glyphs')
var getSimpleString = require('./lib/get-simple-string')

var IDENTITY = [1,0,0,0,
                0,1,0,0,
                0,0,1,0,
                0,0,0,1]

var ab = ArrayBuffer
var dv = DataView

function isTypedArray(a) {
    return ab.isView(a) && !(a instanceof dv)
}

function isArrayOrTypedArray(a) {
    return Array.isArray(a) || isTypedArray(a)
}

module.exports = createPointCloud

function transformMat4(x, m) {
  var x0 = x[0]
  var x1 = x[1]
  var x2 = x[2]
  var x3 = x[3]
  x[0] = m[0] * x0 + m[4] * x1 + m[8]  * x2 + m[12] * x3
  x[1] = m[1] * x0 + m[5] * x1 + m[9]  * x2 + m[13] * x3
  x[2] = m[2] * x0 + m[6] * x1 + m[10] * x2 + m[14] * x3
  x[3] = m[3] * x0 + m[7] * x1 + m[11] * x2 + m[15] * x3
  return x
}

function project(p, v, m, x) {
  transformMat4(x, x, m)
  transformMat4(x, x, v)
  return transformMat4(x, x, p)
}

function ScatterPlotPickResult(index, position) {
  this.index = index
  this.dataCoordinate = this.position = position
}

function fixOpacity(a) {
  if(a === true) return 1
  if(a > 1) return 1
  return a
}

function PointCloud(
  gl,
  shader,
  orthoShader,
  projectShader,
  pointBuffer,
  colorBuffer,
  glyphBuffer,
  idBuffer,
  vao,
  pickPerspectiveShader,
  pickOrthoShader,
  pickProjectShader) {

  this.gl              = gl

  this.pixelRatio      = 1

  this.shader          = shader
  this.orthoShader     = orthoShader
  this.projectShader   = projectShader

  this.pointBuffer     = pointBuffer
  this.colorBuffer     = colorBuffer
  this.glyphBuffer     = glyphBuffer
  this.idBuffer        = idBuffer
  this.vao             = vao
  this.vertexCount     = 0
  this.lineVertexCount = 0

  // disc markers (see _updateDisc): 'glyph' keeps the vectorised glyph meshes
  this.markerRender    = 'glyph'
  this.discActive      = false
  this.discBlocker     = ''
  this.discHardEdge    = false
  this.discSet         = null
  this.discCur         = null
  this.lodStride       = 0   // > 1 draws every lodStride-th disc (a preview; never the pick pass)
  this.discOutline     = false
  this.lineColorBuffer = null
  this.sizeBuffer      = null
  this.pointSizeRange  = null

  this.opacity         = 1
  this.hasAlpha        = false

  this.lineWidth       = 0
  this.projectScale    = [2.0/3.0, 2.0/3.0, 2.0/3.0]
  this.projectOpacity  = [1, 1, 1]
  this.projectHasAlpha  = false

  this.pickId                = 0
  this.pickPerspectiveShader = pickPerspectiveShader
  this.pickOrthoShader       = pickOrthoShader
  this.pickProjectShader     = pickProjectShader
  this.points                = []

  this._selectResult = new ScatterPlotPickResult(0, [0,0,0])

  this.useOrtho = true
  this.bounds   = [[ Infinity,Infinity,Infinity],
                   [-Infinity,-Infinity,-Infinity]]

  //Axes projections
  this.axesProject = [ true, true, true ]
  this.axesBounds = [[-Infinity,-Infinity,-Infinity],
                     [ Infinity, Infinity, Infinity]]

  this.highlightId    = [1,1,1,1]
  this.highlightScale = 2

  this.clipBounds = [[-Infinity,-Infinity,-Infinity],
                     [ Infinity, Infinity, Infinity]]

  this.dirty = true
}

var proto = PointCloud.prototype

proto.pickSlots = 1

proto.setPickBase = function(pickBase) {
  this.pickId = pickBase
}

proto.isTransparent = function() {
  if(this.hasAlpha)  {
    return true
  }
  for(var i=0; i<3; ++i) {
    if(this.axesProject[i] && this.projectHasAlpha) {
      return true
    }
  }
  return false
}

proto.isOpaque = function() {
  if(!this.hasAlpha)  {
    return true
  }
  for(var i=0; i<3; ++i) {
    if(this.axesProject[i] && !this.projectHasAlpha) {
      return true
    }
  }
  return false
}

var VIEW_SHAPE = [0,0]
var U_VEC = [0,0,0]
var V_VEC = [0,0,0]
var MU_VEC = [0,0,0,1]
var MV_VEC = [0,0,0,1]
var SCRATCH_MATRIX = IDENTITY.slice()
var SCRATCH_VEC = [0,0,0]
var CLIP_BOUNDS = [[0,0,0], [0,0,0]]

function zeroVec(a) {
  a[0] = a[1] = a[2] = 0
  return a
}

function augment(hg, af) {
  hg[0] = af[0]
  hg[1] = af[1]
  hg[2] = af[2]
  hg[3] = 1
  return hg
}

function setComponent(out, v, i, x) {
  out[0] = v[0]
  out[1] = v[1]
  out[2] = v[2]
  out[i] = x
  return out
}

function getClipBounds(bounds) {
  var result = CLIP_BOUNDS
  for(var i=0; i<2; ++i) {
    for(var j=0; j<3; ++j) {
      result[i][j] = Math.max(Math.min(bounds[i][j], 1e8), -1e8)
    }
  }
  return result
}

function drawProject(shader, points, camera, pixelRatio, oit) {
  var axesProject = points.axesProject

  var gl         = points.gl
  var uniforms   = shader.uniforms
  var model      = camera.model      || IDENTITY
  var view       = camera.view       || IDENTITY
  var projection = camera.projection || IDENTITY
  var bounds     = points.axesBounds
  var clipBounds = getClipBounds(points.clipBounds)

  var cubeAxis
  if(points.axes && points.axes.lastCubeProps) {
    cubeAxis = points.axes.lastCubeProps.axis
  } else {
    cubeAxis = [1,1,1]
  }

  VIEW_SHAPE[0] = 2.0/gl.drawingBufferWidth
  VIEW_SHAPE[1] = 2.0/gl.drawingBufferHeight

  shader.bind()
  if(oit) setOITUniforms(shader, oit)
  uniforms.view           = view
  uniforms.projection     = projection
  uniforms.screenSize     = VIEW_SHAPE
  uniforms.highlightId    = points.highlightId
  uniforms.highlightScale = points.highlightScale
  uniforms.clipBounds     = clipBounds
  uniforms.pickGroup      = points.pickId / 255.0
  uniforms.pixelRatio     = pixelRatio

  for(var i=0; i<3; ++i) {
    if(!axesProject[i]) {
      continue
    }

    uniforms.scale          = points.projectScale[i]
    uniforms.opacity        = points.projectOpacity[i]

    //Project model matrix
    var pmodel = SCRATCH_MATRIX
    for(var j=0; j<16; ++j) {
      pmodel[j] = 0
    }
    for(var j=0; j<4; ++j) {
      pmodel[5*j] = 1
    }
    pmodel[5*i] = 0
    if(cubeAxis[i] < 0) {
      pmodel[12+i] = bounds[0][i]
    } else {
      pmodel[12+i] = bounds[1][i]
    }
    mat4mult(pmodel, model, pmodel)
    uniforms.model = pmodel

    //Compute initial axes
    var u = (i+1)%3
    var v = (i+2)%3
    var du = zeroVec(U_VEC)
    var dv = zeroVec(V_VEC)
    du[u] = 1
    dv[v] = 1

    //Align orientation relative to viewer
    var mdu = project(projection, view, model, augment(MU_VEC, du))
    var mdv = project(projection, view, model, augment(MV_VEC, dv))
    if(Math.abs(mdu[1]) > Math.abs(mdv[1])) {
      var tmp = mdu
      mdu = mdv
      mdv = tmp
      tmp = du
      du = dv
      dv = tmp
      var t = u
      u = v
      v = t
    }
    if(mdu[0] < 0) {
      du[u] = -1
    }
    if(mdv[1] > 0) {
      dv[v] = -1
    }
    var su = 0.0
    var sv = 0.0
    for(var j=0; j<4; ++j) {
      su += Math.pow(model[4*u+j], 2)
      sv += Math.pow(model[4*v+j], 2)
    }
    du[u] /= Math.sqrt(su)
    dv[v] /= Math.sqrt(sv)
    uniforms.axes[0] = du
    uniforms.axes[1] = dv

    //Update fragment clip bounds
    uniforms.fragClipBounds[0] = setComponent(SCRATCH_VEC, clipBounds[0], i, -1e8)
    uniforms.fragClipBounds[1] = setComponent(SCRATCH_VEC, clipBounds[1], i, 1e8)

    points.vao.bind()

    //Draw interior
    points.vao.draw(gl.TRIANGLES, points.vertexCount)

    //Draw edges
    if(points.lineWidth > 0) {
      gl.lineWidth(points.lineWidth * pixelRatio)
      points.vao.draw(gl.LINES, points.lineVertexCount, points.vertexCount)
    }

    points.vao.unbind()
  }
}


var NEG_INFINITY3 = [-1e8, -1e8, -1e8]
var POS_INFINITY3 = [1e8, 1e8, 1e8]
var CLIP_GROUP    = [NEG_INFINITY3, POS_INFINITY3]

// ---------------------------------------------------------------------------
// Disc markers: a circle marker drawn as one gl.POINTS vertex (round cutout in the fragment shader)
// instead of a vectorised "●" glyph mesh of 60 to 104 vertices. The disc has the same screen-aligned constant
// pixel size as the glyph.
//   '●' circle: filled disc, with an outline ring when marker.line.width is above 0 (lineColor attribute)
//   '○' circle-open: hollow ring in the marker colour
// The edge of the disc in the opaque pass is chosen at draw time, see drawDisc.
// ---------------------------------------------------------------------------
var DISC_FILL = '●'
var DISC_OPEN = '○'

var DISC_OUT_OF_RANGE = [
  'bool outOfRange(float a, float b, float p) {',
  '  return ((p > max(a, b)) || (p < min(a, b)));',
  '}',
  'bool outOfRange(vec3 a, vec3 b, vec3 p) {',
  '  return (outOfRange(a.x, b.x, p.x) || outOfRange(a.y, b.y, p.y) || outOfRange(a.z, b.z, p.z));',
  '}'
].join('\n')

function discVert(outline) {
  return [
    outline ? '#define OUTLINE' : '',
    'precision highp float;',
    DISC_OUT_OF_RANGE,
    'attribute vec3 position;',
    'attribute vec4 color;',
    'attribute float size;',
    'attribute vec4 id;',
    '#ifdef OUTLINE',
    'attribute vec4 lineColor;',
    'varying vec4 interpLine;',
    '#endif',
    'uniform mat4 model, view, projection;',
    'uniform vec2 screenSize;',
    'uniform vec3 clipBounds[2];',
    'uniform float highlightScale, pixelRatio, unitA, unitB, lineHalf;',
    'uniform float opacity, lodK;',
    'uniform vec2 unitCenter;',
    'uniform vec4 highlightId;',
    'varying vec4 interpColor;',
    'varying vec4 pickId;',
    'varying float vA;',
    'varying float vB;',
    'varying float vHalf;',
    'varying vec2 vDense;',
    // A preview draws every lodK-th disc. A translucent disc then stands for lodK discs: its alpha a becomes
    // 1 - (1 - a)^lodK, the cover of lodK discs on one pixel. The factor is 1 for a disc of alpha 1 and for a full draw.
    'float lodDense(float alpha) {',
    '  float a = alpha * opacity;',
    '  if (lodK > 1.0 && a > 0.0 && a < 1.0) {',
    '    return (1.0 - pow(1.0 - a, lodK)) / a;',
    '  }',
    '  return 1.0;',
    '}',
    'void main() {',
    '  if (outOfRange(clipBounds[0], clipBounds[1], position)) {',
    '    gl_Position = vec4(0, 0, 0, 0);',
    '    gl_PointSize = 1.0;',
    '    vA = -1.0; vB = 0.0; vHalf = 1.0;',
    '    vDense = vec2(1.0);',
    '  } else {',
    '    float scale = pixelRatio;',
    '    if (distance(highlightId.bgr, id.bgr) < 0.001) {',
    '      scale *= highlightScale;',
    '    }',
    '    vec4 clipPosition = projection * (view * (model * vec4(position, 1.0)));',
    '    clipPosition /= clipPosition.w;',
    '    gl_Position = clipPosition + vec4(screenSize * scale * size * vec2(unitCenter.x, -unitCenter.y), 0.0, 0.0);',
    '    vB = scale * size * unitB;',
    '    vA = unitA < 0.0 ? -1.0 : scale * size * unitA;',
    '    vHalf = vB + lineHalf + 1.0;',
    '    gl_PointSize = 2.0 * vHalf;',
    '    interpColor = color;',
    '    vDense = vec2(lodDense(color.a), 1.0);',
    '    interpColor.a *= vDense.x;',
    '    pickId = id;',
    '#ifdef OUTLINE',
    '    interpLine = lineColor;',
    '    vDense.y = lodDense(lineColor.a);',
    '    interpLine.a *= vDense.y;',
    '#endif',
    '  }',
    '}'
  ].join('\n')
}

function discFrag(outline) {
  return [
    outline ? '#define OUTLINE' : '',
    'precision highp float;',
    'uniform float opacity, hardEdge, lineHalf, a2c, rim;',
    'varying vec4 interpColor;',
    'varying float vA;',
    'varying float vB;',
    'varying float vHalf;',
    'varying vec2 vDense;',
    '#ifdef OUTLINE',
    'varying vec4 interpLine;',
    '#endif',
    'void main() {',
    '  float d = length((gl_PointCoord - 0.5) * 2.0 * vHalf);',
    '  float cf = hardEdge > 0.5 ? step(d, vB) * step(vA, d)',
    '                            : clamp(vB - d + 0.5, 0.0, 1.0) * clamp(d - vA + 0.5, 0.0, 1.0);',
    '  if (interpColor.a * opacity == 0.) cf = 0.;',
    // (the vertex shader made the alpha of a thinned translucent disc denser; the color takes the same factor)
    '  vec4 c = vec4(interpColor.rgb * vDense.x, interpColor.a) * (opacity * cf);',
    '#ifdef OUTLINE',
    '  float e = min(abs(d - vB), vA < 0.0 ? 1e6 : abs(d - vA));',   // outer edge, plus the inner edge of a ring
    '  float cl = hardEdge > 0.5 ? step(e, lineHalf) : clamp(lineHalf - e + 0.5, 0.0, 1.0);',
    '  c = c * (1.0 - cl) + vec4(interpLine.rgb * vDense.y, interpLine.a) * (opacity * cl);',
    '  if (cf + cl <= 0.0) discard;',
    '#else',
    '  if (cf <= 0.0) discard;',
    '#endif',
    '  if (rim > -0.5) {',
    '    if (rim < 0.5 && c.a < 0.999) discard;',   // pass 0: fully covered pixels only (opaque cores, depth written)
    '    if (rim > 0.5 && (c.a >= 0.999 || c.a <= 0.0)) discard;',   // pass 1: partial-coverage rim pixels, blended over
    '  }',
    '  gl_FragColor = a2c > 0.5 ? vec4(c.rgb / max(c.a, 1e-4), c.a) : c;',   // pure a2c: full colour, alpha = coverage (alpha channel is masked)
    '}'
  ].join('\n')
}

var DISC_PICK_FRAG = [
  'precision highp float;',
  'uniform float pickGroup, lineHalf;',
  'varying vec4 pickId;',
  'varying float vA;',
  'varying float vB;',
  'varying float vHalf;',
  'void main() {',
  '  float d = length((gl_PointCoord - 0.5) * 2.0 * vHalf);',
  '  if (d > vB + lineHalf || d < (vA < 0.0 ? vA : vA - lineHalf)) discard;',
  '  gl_FragColor = vec4(pickGroup, pickId.bgr);',
  '}'
].join('\n')

function createDiscShader(gl, outline, pick) {
  var shader = createShaderWrapper(gl, {vertex: discVert(outline), fragment: pick ? DISC_PICK_FRAG : discFrag(outline)})
  var attr = shader.attributes
  attr.position.location = 0
  attr.color.location = 1
  attr.size.location = 2
  attr.id.location = 3
  if(outline && attr.lineColor) attr.lineColor.location = 4
  return shader
}

// 'fill', 'open', or '' when the symbols are anything else
function discKind(glyphs, n) {
  var first
  if(isArrayOrTypedArray(glyphs)) {
    if(glyphs.length < n || n === 0) return ''
    first = glyphs[0]
    for(var i = 0; i < n; ++i) if(glyphs[i] !== first) return ''
  } else {
    first = glyphs
  }
  return first === DISC_FILL ? 'fill' : first === DISC_OPEN ? 'open' : ''
}

// Returns '' when the disc path can draw this update, otherwise the reason it cannot
proto._discBlocker = function(options) {
  var mode = this.markerRender
  if(mode !== 'disc' && mode !== 'auto') return 'markerRender is ' + mode
  if(!options.position && !options.positionsKept) return 'no positions'
  if(!this.useOrtho) return 'perspective sizing'
  for(var i = 0; i < 3; ++i) if(this.axesProject[i]) return 'axes projection'
  var angles = options.angle
  if(angles && (!isArrayOrTypedArray(angles) || angles.length)) return 'marker angle'
  var al = options.alignment
  if(al && (al.length !== 2 || al[0] || al[1])) return 'alignment'
  var kind = discKind(options.glyph, this._count(options))
  if(!kind) return 'symbol is not circle or circle-open'
  return ''
}

proto._discSetup = function(kind, outline) {
  var gl = this.gl
  if(!this.sizeBuffer) this.sizeBuffer = createBuffer(gl)
  if(outline && !this.lineColorBuffer) this.lineColorBuffer = createBuffer(gl)
  var key = outline ? 'outline' : 'plain'
  if(!this.discSet) this.discSet = {}
  if(!this.discSet[key]) {
    var attrs = [
      { buffer: this.pointBuffer, size: 3, type: gl.FLOAT },
      { buffer: this.colorBuffer, size: 4, type: gl.FLOAT },
      { buffer: this.sizeBuffer, size: 1, type: gl.FLOAT },
      { buffer: this.idBuffer, size: 4, type: gl.UNSIGNED_BYTE, normalized: true }
    ]
    if(outline) attrs.push({ buffer: this.lineColorBuffer, size: 4, type: gl.FLOAT })
    this.discSet[key] = {
      shader: createDiscShader(gl, outline, false),
      pickShader: createDiscShader(gl, outline, true),
      vao: createVAO(gl, attrs),
      attrs: attrs,
      lod: null
    }
  }
  this.discCur = this.discSet[key]
  this.discOutline = outline
  // Radii of the glyph, in the units the glyph shaders use (already divided by the pixelRatio the glyph was cached with).
  // The disc is centred on the point: the glyph's own centre sits a little off (font bearings, up to ~0.012 * size px)
  // and differs between glyph cache entries, so it is not reproduced.
  var font = {family: 'normal', style: 'normal', weight: 'normal', variant: 'normal'}
  var g = get_glyphData(kind === 'open' ? DISC_OPEN : DISC_FILL, font, this.pixelRatio)
  var b = g.bounds
  var cx = 0.5 * (b[0][0] + b[1][0])
  var cy = 0.5 * (b[0][1] + b[1][1])
  var lp = g.lines.positions
  var rs = []
  var i
  if(kind === 'fill') {
    var s = 0
    for(i = 0; i < lp.length; ++i) s += Math.hypot(lp[i][0] - cx, lp[i][1] - cy)
    this.discUnit = {cx: 0, cy: 0, a: -1, b: s / lp.length}
  } else {
    // ring: outer and inner polygon radii
    var mp = g.mesh.positions
    var rmin = Infinity, rmax = -Infinity
    for(i = 0; i < mp.length; ++i) {
      var r = Math.hypot(mp[i][0] - cx, mp[i][1] - cy)
      rs.push(r); rmin = Math.min(rmin, r); rmax = Math.max(rmax, r)
    }
    var mid = 0.5 * (rmin + rmax), so = 0, no = 0, si = 0, ni = 0
    for(i = 0; i < rs.length; ++i) {
      if(rs[i] > mid) { so += rs[i]; no++ } else { si += rs[i]; ni++ }
    }
    this.discUnit = {cx: 0, cy: 0, a: si / ni, b: so / no}
  }
}

// Whether a sprite of this marker size (device pixels, +2 for the antialiasing margin) fits the driver's point size cap
proto._discSizeFits = function(maxSize) {
  var gl = this.gl
  var range = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)
  this.pointSizeRange = [range[0], range[1]]
  var maxPx = 2 * (maxSize * this.discUnit.b * this.pixelRatio * Math.max(1, this.highlightScale || 1) +
                   this._discLineHalf(this.pixelRatio) + 1)
  if(maxPx > range[1]) {
    this.discBlocker = 'marker size ' + maxPx.toFixed(0) + ' px exceeds point size cap ' + range[1]
    return false
  }
  return true
}

// Positions given as one flat Float32Array (x, y, z per point)
function isFlatPositions(points) {
  return !!points && ArrayBuffer.isView(points)
}
function positionCount(points) {
  return isFlatPositions(points) ? Math.floor(points.length / 3) : points.length
}
function unflattenPositions(flat) {
  var n = positionCount(flat)
  var out = new Array(n)
  for(var i = 0; i < n; ++i) out[i] = [flat[3 * i], flat[3 * i + 1], flat[3 * i + 2]]
  out.bounds = flat.bounds
  return out
}

// One colour, one size or no pick ids for every point of a trace are
// drawn from constant vertex attributes instead of per-point buffers (16, 4
// and 4 bytes a point); the values are the same floats the buffers held
proto._discConstAttrs = function(gl) {
  var c = this.discConst
  if(c && c.color) {
    gl.disableVertexAttribArray(1)
    gl.vertexAttrib4f(1, c.color[0], c.color[1], c.color[2], c.color[3])
  } else gl.enableVertexAttribArray(1)
  if(c && c.size !== null) {
    gl.disableVertexAttribArray(2)
    gl.vertexAttrib1f(2, c.size)
  } else gl.enableVertexAttribArray(2)
  if(c && c.noPick) {
    // the "no highlight" id: hover is off for this trace, so it is never picked
    gl.disableVertexAttribArray(3)
    gl.vertexAttrib4f(3, 1, 1, 1, 1)
  } else gl.enableVertexAttribArray(3)
}

// The disc path for flat positions with one colour and one size:
// the positions are uploaded as given when every point is finite
proto._updateDiscFlat = function(options, points, n, outline) {
  var colors = options.color
  var sizes = options.size
  var color = [0, 0, 0, 1]
  if(isArrayOrTypedArray(colors)) {
    if(colors.length === 3) { color[0] = colors[0]; color[1] = colors[1]; color[2] = colors[2] }
    else if(colors.length === 4) {
      color[0] = colors[0]; color[1] = colors[1]; color[2] = colors[2]; color[3] = colors[3]
      if(!this.hasAlpha && colors[3] < 1) this.hasAlpha = true
    }
  }
  var size = sizes ? +sizes : 12
  var pick = options.pick !== false

  // The same positions as at the last update (positionsKept): the position and id buffers stay, and so does
  // the pick buffer when the size is the same (the pick pass reads neither colour nor opacity)
  if(options.positionsKept) {
    var fs = this.flatState
    if(fs.n !== n || fs.pick !== pick || outline || fs.outline) return false
    fs.size = size
    fs.kind = this._kind
    fs.kept++
    this.discConst = {color: color, size: size, noPick: !pick}
    return true
  }

  var lowerBound = [ Infinity, Infinity, Infinity]
  var upperBound = [-Infinity,-Infinity,-Infinity]
  var finite = true
  // The caller has scanned the points (every point finite, bounds given)
  var scanned = points.finite === true && !!points.bounds
  for(var i = 0; i < n && !scanned; ++i) {
    var x0 = points[3 * i], x1 = points[3 * i + 1], x2 = points[3 * i + 2]
    if(x0 - x0 !== 0 || x1 - x1 !== 0 || x2 - x2 !== 0) { finite = false; continue }   // NaN or infinite
    if(x0 < lowerBound[0]) lowerBound[0] = x0
    if(x0 > upperBound[0]) upperBound[0] = x0
    if(x1 < lowerBound[1]) lowerBound[1] = x1
    if(x1 > upperBound[1]) upperBound[1] = x1
    if(x2 < lowerBound[2]) lowerBound[2] = x2
    if(x2 > upperBound[2]) upperBound[2] = x2
  }

  var m = n
  var positionArray = null
  var idArray = null
  if(!finite) {
    // drop the points that are not finite, as the per-point path does; ids keep the original index
    positionArray = pool.mallocFloat(3 * n)
    if(pick) idArray = pool.mallocUint32(n)
    m = 0
    for(var i = 0; i < n; ++i) {
      var x0 = points[3 * i], x1 = points[3 * i + 1], x2 = points[3 * i + 2]
      if(x0 - x0 !== 0 || x1 - x1 !== 0 || x2 - x2 !== 0) continue
      positionArray[3 * m] = x0; positionArray[3 * m + 1] = x1; positionArray[3 * m + 2] = x2
      if(idArray) idArray[m] = i
      m += 1
    }
  } else if(pick) {
    idArray = pool.mallocUint32(n)
    for(var i = 0; i < n; ++i) idArray[i] = i
  }

  // bounds from the doubles the positions were rounded from, when the caller kept them (scatter3d convert)
  this.bounds = points.bounds || [lowerBound, upperBound]
  this.points = pick ? points : null   // a trace that is never picked does not keep its positions
  this.pointCount = n
  this.vertexCount = m
  this.lineVertexCount = 0
  this.discConst = {color: color, size: size, noPick: !pick}

  this.pointBuffer.update(positionArray ? positionArray.subarray(0, 3 * m) : points)
  this.colorBuffer.update(1)
  this.sizeBuffer.update(1)
  if(idArray) this.idBuffer.update(idArray.subarray(0, m))
  else this.idBuffer.update(1)
  if(outline) {
    var lc = options.lineColor, lca = new Float32Array(4 * m), l = [0, 0, 0, 1]
    if(isArrayOrTypedArray(lc) && (lc.length === 3 || lc.length === 4)) {
      l[0] = lc[0]; l[1] = lc[1]; l[2] = lc[2]; l[3] = lc.length === 4 ? lc[3] : 1
      if(!this.hasAlpha && l[3] < 1) this.hasAlpha = true
    }
    for(var i = 0; i < m; ++i) { lca[4 * i] = l[0]; lca[4 * i + 1] = l[1]; lca[4 * i + 2] = l[2]; lca[4 * i + 3] = l[3] }
    this.lineColorBuffer.update(lca)
  } else if(this.lineColorBuffer) this.lineColorBuffer.update(1)
  this.glyphBuffer.update(1)

  if(positionArray) pool.free(positionArray)
  if(idArray) pool.free(idArray)
  this.flatState = {n: n, pick: pick, outline: !!outline, size: size, kind: this._kind, kept: 0}
  return true
}

// Fill the disc buffers, 1 vertex per point. Returns false if the disc path cannot be used.
// The number of points of an update; with positionsKept, that of the buffers kept from the last one
proto._count = function(options) {
  return options.positionsKept ? this.flatState.n : positionCount(options.position)
}

proto._updateDisc = function(options) {
  var gl = this.gl
  var points = options.position
  var n = this._count(options)
  var kind = discKind(options.glyph, n)
  this._kind = kind
  var outline = this.lineWidth > 0
  try {
    this._discSetup(kind, outline)
  } catch(e) {
    this.discBlocker = 'disc shader failed: ' + e
    return false
  }

  if(isFlatPositions(points) || options.positionsKept) {
    var fc = options.color
    var flc = options.lineColor
    var perPoint = (isArrayOrTypedArray(fc) && isArrayOrTypedArray(fc[0])) || isArrayOrTypedArray(options.size) ||
                   (outline && isArrayOrTypedArray(flc) && isArrayOrTypedArray(flc[0]))
    if(!perPoint) {
      if(!this._discSizeFits(options.size ? +options.size : 12)) return false
      return this._updateDiscFlat(options, points, n, outline)
    }
    if(options.positionsKept) return false
    points = unflattenPositions(points)
  }

  var colors = options.color
  var lineColors = options.lineColor
  var sizes  = options.size

  var positionArray = pool.mallocFloat(3 * n)
  var colorArray    = pool.mallocFloat(4 * n)
  var sizeArray     = pool.mallocFloat(n)
  var idArray       = pool.mallocUint32(n)
  var lineArray     = outline ? pool.mallocFloat(4 * n) : null

  var lowerBound = [ Infinity, Infinity, Infinity]
  var upperBound = [-Infinity,-Infinity,-Infinity]
  var color = [0, 0, 0, 1]
  var lineColor = [0, 0, 0, 1]
  var isColorArray = isArrayOrTypedArray(colors) && isArrayOrTypedArray(colors[0])
  var isLineColorArray = isArrayOrTypedArray(lineColors) && isArrayOrTypedArray(lineColors[0])
  var sizeIsArray = isArrayOrTypedArray(sizes)
  var sizeScalar = sizeIsArray ? 0 : sizes ? +sizes : 12
  var maxSize = 0
  var m = 0

  fill_loop:
  for(var i = 0; i < n; ++i) {
    var x = points[i]
    for(var j = 0; j < 3; ++j) {
      if(isNaN(x[j]) || !isFinite(x[j])) continue fill_loop
    }

    if(isArrayOrTypedArray(colors)) {
      var c
      if(isColorArray) c = i < colors.length ? colors[i] : [0, 0, 0, 0]
      else c = colors
      if(c.length === 3) {
        color[0] = c[0]; color[1] = c[1]; color[2] = c[2]; color[3] = 1
      } else if(c.length === 4) {
        color[0] = c[0]; color[1] = c[1]; color[2] = c[2]; color[3] = c[3]
        // a fully transparent fill under an outline draws nothing: the outline ring stays opaque
        if(!this.hasAlpha && c[3] < 1 && !(c[3] === 0 && outline)) this.hasAlpha = true
      }
    } else {
      color[0] = color[1] = color[2] = 0
      color[3] = 1
    }

    if(outline) {
      if(isArrayOrTypedArray(lineColors)) {
        var lc
        if(isLineColorArray) lc = i < lineColors.length ? lineColors[i] : [0, 0, 0, 0]
        else lc = lineColors
        if(lc.length === 3) {
          lineColor[0] = lc[0]; lineColor[1] = lc[1]; lineColor[2] = lc[2]; lineColor[3] = 1
        } else if(lc.length === 4) {
          lineColor[0] = lc[0]; lineColor[1] = lc[1]; lineColor[2] = lc[2]; lineColor[3] = lc[3]
          if(!this.hasAlpha && lc[3] < 1) this.hasAlpha = true
        }
      } else {
        lineColor[0] = lineColor[1] = lineColor[2] = 0
        lineColor[3] = 1
      }
      lineArray[4 * m]     = lineColor[0]
      lineArray[4 * m + 1] = lineColor[1]
      lineArray[4 * m + 2] = lineColor[2]
      lineArray[4 * m + 3] = lineColor[3]
    }

    var size = sizeIsArray ? (i < sizes.length ? +sizes[i] : 12) : sizeScalar
    if(size > maxSize) maxSize = size

    for(var j = 0; j < 3; ++j) {
      positionArray[3 * m + j] = x[j]
      if(x[j] > upperBound[j]) upperBound[j] = x[j]
      if(x[j] < lowerBound[j]) lowerBound[j] = x[j]
    }
    colorArray[4 * m]     = color[0]
    colorArray[4 * m + 1] = color[1]
    colorArray[4 * m + 2] = color[2]
    colorArray[4 * m + 3] = color[3]
    sizeArray[m] = size
    idArray[m] = i
    m += 1
  }

  // Largest sprite in device pixels (+2 for the antialiasing margin) against the driver's point size cap
  if(!this._discSizeFits(maxSize)) {
    pool.free(positionArray)
    pool.free(colorArray)
    pool.free(sizeArray)
    pool.free(idArray)
    if(lineArray) pool.free(lineArray)
    return false
  }

  this.bounds = points.bounds || [lowerBound, upperBound]
  this.points = points
  this.pointCount = n
  this.vertexCount = m
  this.lineVertexCount = 0
  this.discConst = null

  this.pointBuffer.update(positionArray.subarray(0, 3 * m))
  this.colorBuffer.update(colorArray.subarray(0, 4 * m))
  this.sizeBuffer.update(sizeArray.subarray(0, m))
  this.idBuffer.update(idArray.subarray(0, m))
  if(outline) this.lineColorBuffer.update(lineArray.subarray(0, 4 * m))
  else if(this.lineColorBuffer) this.lineColorBuffer.update(1)
  this.glyphBuffer.update(1) // release the glyph buffer, it is not used by discs

  pool.free(positionArray)
  pool.free(colorArray)
  pool.free(sizeArray)
  pool.free(idArray)
  if(lineArray) pool.free(lineArray)
  return true
}

// Half width in device pixels of the outline ring. The ring is drawn in the fragment shader, not with GL lines, so
// marker.line.width applies as requested: ALIASED_LINE_WIDTH_RANGE only limits the glyph path.
proto._discLineHalf = function(pixelRatio) {
  if(!this.discOutline) return 0
  return 0.5 * this.lineWidth * pixelRatio
}

// the discs a preview can thin out (0 when the markers are not discs)
proto.lodPoints = function() {
  return this.discActive ? this.vertexCount : 0
}

// A second vertex array of the same buffers with the element indices 0, k, 2k, ... for a preview of every
// k-th disc; kept until k or the number of discs changes. Null when 32-bit element indices are missing.
proto._discLod = function(set, k) {
  var gl = this.gl
  var count = Math.ceil(this.vertexCount / k)
  var lod = set.lod
  if(lod && lod.k === k && lod.count === count) return lod
  if(this.lodIndex32 === undefined) {
    this.lodIndex32 = !!((typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext) ||
                         gl.getExtension('OES_element_index_uint'))
  }
  if(!this.lodIndex32 || !count) return null
  var index = new Uint32Array(count)
  for(var i = 0; i < count; ++i) index[i] = i * k
  if(lod) {
    lod.elements.update(index)
  } else {
    lod = set.lod = {elements: createBuffer(gl, index, gl.ELEMENT_ARRAY_BUFFER)}
    lod.vao = createVAO(gl, set.attrs, lod.elements, gl.UNSIGNED_INT)
  }
  lod.k = k
  lod.count = count
  return lod
}

function drawDisc(points, camera, pixelRatio, pick, hard, oitShader, oit) {
  var gl = points.gl
  var set = points.discCur
  var shader = oitShader || (pick ? set.pickShader : set.shader)
  var uniforms = shader.uniforms
  shader.bind()
  if(oit) setOITUniforms(shader, oit)
  uniforms.model      = camera.model      || IDENTITY
  uniforms.view       = camera.view       || IDENTITY
  uniforms.projection = camera.projection || IDENTITY
  VIEW_SHAPE[0]       = 2.0/gl.drawingBufferWidth
  VIEW_SHAPE[1]       = 2.0/gl.drawingBufferHeight
  uniforms.screenSize     = VIEW_SHAPE
  uniforms.highlightId    = points.highlightId
  uniforms.highlightScale = points.highlightScale
  uniforms.clipBounds     = points.axes.bounds
  uniforms.opacity        = points.opacity
  uniforms.pickGroup      = points.pickId / 255.0
  uniforms.pixelRatio     = pixelRatio
  uniforms.unitA          = points.discUnit.a
  uniforms.unitB          = points.discUnit.b
  uniforms.unitCenter     = [points.discUnit.cx, points.discUnit.cy]
  uniforms.lineHalf       = points._discLineHalf(pixelRatio)
  // Opaque pass, soft edges, in order of preference:
  //  1. Multisampled target and an opaque clear alpha: pure alpha-to-coverage. Full colour, blending off, alpha written as
  //     coverage only (the alpha channel is masked off, it stays 1). Every sample is either fully this disc (with depth) or
  //     untouched, so the result does not depend on draw order, exactly like MSAA of the glyph meshes.
  //  2. Transparent canvas (the plotly default scene background) or an export: hard cores with depth write, then the
  //     antialiased rim blended over (premultiplied) with the depth test and no depth write. This doubles the draw cost, so
  //     interactive draws only use it when points.discRimScreen is set; otherwise they keep the hard alpha-1 edge.
  var samples = hard && !pick ? gl.getParameter(gl.SAMPLES) : 0
  var clearAlpha = hard && !pick ? gl.getParameter(gl.COLOR_CLEAR_VALUE)[3] : 0
  var a2c = !!(hard && !pick && points.discA2C !== false && samples > 0 && clearAlpha >= 0.999)
  var rimPass = !!(hard && !pick && !a2c && !points.discHardEdge &&
                   (points.discExport || (points.discRimScreen === true && samples > 0)))
  uniforms.hardEdge       = (hard && !a2c && !rimPass || points.discHardEdge) ? 1 : 0
  points.discPath         = pick ? 'pick' : a2c ? 'a2c' : rimPass ? 'rim' : (hard || points.discHardEdge) ? 'hard' : 'smooth'   // last draw path, for diagnostics
  uniforms.a2c            = a2c ? 1 : 0
  uniforms.rim            = rimPass ? 0 : -1
  if(a2c) {
    gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE)
    gl.disable(gl.BLEND)
    gl.colorMask(true, true, true, false)
  }

  // a preview draws every lodStride-th disc through an index buffer; the pick pass draws them all
  var vao = set.vao
  var count = points.vertexCount
  var lod = !pick && points.lodStride > 1 ? points._discLod(set, points.lodStride) : null
  if(lod) {
    vao = lod.vao
    count = lod.count
  }
  // the thinned discs are drawn denser, see lodDense in the vertex shader
  uniforms.lodK = lod ? points.lodStride : 1
  vao.bind()
  points._discConstAttrs(gl)
  vao.draw(gl.POINTS, count)
  if(rimPass) {
    uniforms.rim = 1
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.depthMask(false)
    vao.draw(gl.POINTS, count)
    gl.depthMask(true)
    gl.disable(gl.BLEND)
  }
  vao.unbind()
  if(a2c) {
    gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE)
    gl.colorMask(true, true, true, true)
  }
}

function drawFull(shader, pshader, points, camera, pixelRatio, transparent, forceDraw, oit) {
  var gl = points.gl

  if(transparent === points.projectHasAlpha || forceDraw) {
    drawProject(pshader, points, camera, pixelRatio, oit)
  }

  if(transparent === points.hasAlpha || forceDraw) {

    if(points.discActive) {
      var isPick = pshader === points.pickProjectShader
      drawDisc(points, camera, pixelRatio, isPick, isPick || !transparent)
      return
    }

    shader.bind()
    var uniforms = shader.uniforms
    if(oit) setOITUniforms(shader, oit)

    uniforms.model      = camera.model      || IDENTITY
    uniforms.view       = camera.view       || IDENTITY
    uniforms.projection = camera.projection || IDENTITY

    VIEW_SHAPE[0]       = 2.0/gl.drawingBufferWidth
    VIEW_SHAPE[1]       = 2.0/gl.drawingBufferHeight
    uniforms.screenSize = VIEW_SHAPE

    uniforms.highlightId    = points.highlightId
    uniforms.highlightScale = points.highlightScale

    uniforms.fragClipBounds = CLIP_GROUP
    uniforms.clipBounds     = points.axes.bounds

    uniforms.opacity    = points.opacity
    uniforms.pickGroup  = points.pickId / 255.0

    uniforms.pixelRatio = pixelRatio

    points.vao.bind()

    //Draw interior
    points.vao.draw(gl.TRIANGLES, points.vertexCount)

    //Draw edges
    if(points.lineWidth > 0) {
      gl.lineWidth(points.lineWidth * pixelRatio)
      points.vao.draw(gl.LINES, points.lineVertexCount, points.vertexCount)
    }

    points.vao.unbind()
  }


}

proto.draw = function(camera) {
  var shader = this.useOrtho ? this.orthoShader : this.shader
  drawFull(shader, this.projectShader, this, camera, this.pixelRatio, false, false)
}

proto.drawTransparent = function(camera) {
  var shader = this.useOrtho ? this.orthoShader : this.shader
  drawFull(shader, this.projectShader, this, camera, this.pixelRatio, true, false)
}

// ---- draw this object into one of the order independent passes ----
proto.isOIT = true

function setOITUniforms(shader, oit) {
  var u = shader.uniforms
  u.oitMap = oit.map
  u.oitInvSize = oit.invSize
  u.oitGroup = oit.group
  if(oit.pass > 0 && oit.anchored) u.oitAnchor = oit.anchorUnit
  if(oit.pass === 2) {
    for(var i = 0; i < oit.K / 4; ++i) u['oitTau' + i] = oit.tauUnit + i
  }
}

// The disc shaders for the OIT passes: the disc vertex shader plus the view depth, and the OIT fragment shader
function getOITDiscShader(gl, o, outline) {
  var entry = shaders.oitCacheEntry(gl)
  var key = 'disc-' + (outline ? 'o-' : 'p-') + (o.pass === 0 ? '0' : [o.pass, o.K, o.anchored ? 1 : 0, o.mrt ? 1 : 0].join('-'))
  if(!entry.map[key]) {
    var vert = discVert(outline)
    var anchor = '    interpColor = color;'
    if(vert.indexOf(anchor) < 0 || vert.indexOf('varying float vA;') < 0) throw new Error('oit: cannot patch disc vertex shader')
    vert = vert.replace('varying float vA;', 'varying float vA;\nvarying float oitZ;')
               .replace(anchor, anchor + '\n    oitZ = (view * (model * vec4(position, 1.0))).z;')
    var frag = shaders.oitFragSrc({pass: o.pass, K: o.K, anchored: o.anchored, mrt: o.mrt, disc: true, outline: outline})
    var shader = createShaderWrapper(gl, {vertex: vert, fragment: frag})
    var attr = shader.attributes
    attr.position.location = 0
    attr.color.location = 1
    attr.size.location = 2
    attr.id.location = 3
    if(outline && attr.lineColor) attr.lineColor.location = 4
    entry.map[key] = shader
  }
  return entry.map[key]
}

proto.drawOIT = function(camera, oit) {
  if(this.discActive) {
    if(this.hasAlpha) drawDisc(this, camera, this.pixelRatio, false, false, getOITDiscShader(this.gl, oit, this.discOutline), oit)
    return
  }
  var sh = shaders.getOITShaders(this.gl, oit)
  var shader = this.useOrtho ? sh.ortho : sh.perspective
  drawFull(shader, sh.project, this, camera, this.pixelRatio, true, false, oit)
}

proto.drawPick = function(camera) {
  var shader = this.useOrtho ? this.pickOrthoShader : this.pickPerspectiveShader
  drawFull(shader, this.pickProjectShader, this, camera, 1, true, true)
}

proto.pick = function(selected) {
  if(!selected) {
    return null
  }
  if(selected.id !== this.pickId) {
    return null
  }
  // A cloud that is never picked gives no hit. Nor does one with more points than the 24 bits of the point index
  // in the pick buffer can tell apart (the last value means none): its ids would name other points
  if(this.noPick || this.pointCount > 16777215) {
    return null
  }
  var x = selected.value[2] + (selected.value[1]<<8) + (selected.value[0]<<16)
  if(x >= this.pointCount || x < 0) {
    return null
  }

  if(!this.points) return null

  //Unpack result
  var result = this._selectResult
  result.index = x
  if(isFlatPositions(this.points)) {
    for(var i=0; i<3; ++i) {
      result.position[i] = result.dataCoordinate[i] = this.points[3 * x + i]
    }
    return result
  }
  var coord = this.points[x]
  for(var i=0; i<3; ++i) {
    result.position[i] = result.dataCoordinate[i] = coord[i]
  }
  return result
}

proto.highlight = function(selection) {
  if(!selection) {
    this.highlightId = [1,1,1,1]
  } else {
    var pointId = selection.index
    var a0 =  pointId     &0xff
    var a1 = (pointId>>8) &0xff
    var a2 = (pointId>>16)&0xff
    this.highlightId = [a0/255.0, a1/255.0, a2/255.0, 0]
  }
}

function get_glyphData(glyphs, index, font, pixelRatio) {
  var str

  // use the data if presented in an array
  if(isArrayOrTypedArray(glyphs)) {
    if(index < glyphs.length) {
      str = glyphs[index]
    } else {
      str = undefined
    }
  } else {
    str = glyphs
  }

  str = getSimpleString(str) // this would handle undefined cases

  var visible = true
  if(isAllBlank(str)) {
    str = '▼' // Note: this special character may have minimum number of surfaces
    visible = false
  }

  if(!font) font = {}

  var family = font.family
  if(isArrayOrTypedArray(family)) family = family[index]
  if(!family) family = "normal"

  var weight = font.weight
  if(isArrayOrTypedArray(weight)) weight = weight[index]
  if(!weight) weight = "normal"

  var style = font.style
  if(isArrayOrTypedArray(style)) style = style[index]
  if(!style) style = "normal"

  var variant = font.variant
  if(isArrayOrTypedArray(variant)) variant = variant[index]
  if(!variant) variant = "normal"

  var glyph = getGlyph(str, {
    family: family,
    weight: weight,
    style: style,
    variant: variant,
  }, pixelRatio)


  var glyph = getGlyph(str, font, pixelRatio)

  return { mesh:glyph[0],
          lines:glyph[1],
         bounds:glyph[2],
        visible:visible };
}



proto.update = function(options) {

  options = options || {}

  if('perspective' in options) {
    this.useOrtho = !options.perspective
  }
  if('orthographic' in options) {
    this.useOrtho = !!options.orthographic
  }
  if('lineWidth' in options) {
    this.lineWidth = options.lineWidth
  }
  if('project' in options) {
    if(isArrayOrTypedArray(options.project)) {
      this.axesProject = options.project
    } else {
      var v = !!options.project
      this.axesProject = [v,v,v]
    }
  }
  if('projectScale' in options) {
    if(isArrayOrTypedArray(options.projectScale)) {
      this.projectScale = options.projectScale.slice()
    } else {
      var s = +options.projectScale
      this.projectScale = [s,s,s]
    }
  }

  this.projectHasAlpha = false // default to no transparent draw
  if('projectOpacity' in options) {
    if(isArrayOrTypedArray(options.projectOpacity)) {
      this.projectOpacity = options.projectOpacity.slice()
    } else {
      var s = +options.projectOpacity
      this.projectOpacity = [s,s,s]
    }
    for(var i=0; i<3; ++i) {
      this.projectOpacity[i] = fixOpacity(this.projectOpacity[i]);
      if(this.projectOpacity[i] < 1) {
        this.projectHasAlpha = true;
      }
    }
  }

  this.hasAlpha = false // default to no transparent draw
  if('opacity' in options) {
    this.opacity = fixOpacity(options.opacity)
    if(this.opacity < 1) {
      this.hasAlpha = true;
    }
  }

  //Set dirty flag
  this.dirty = true

  // A cloud that is never picked (hoverinfo 'skip'). The scene draws no pick pass when no object can be picked.
  if('pick' in options) this.noPick = options.pick === false

  //Create new buffers
  var points = options.position

  //Circle markers as 1 vertex discs
  if('markerRender' in options) this.markerRender = options.markerRender
  if('discHardEdge' in options) this.discHardEdge = !!options.discHardEdge
  // With positionsKept the caller sends no positions; if the buffers of the last update cannot serve
  // this one, positionsMissing asks for them
  var kept = !!options.positionsKept
  this.positionsMissing = false
  if(!kept) this.flatState = null
  else if(!this.flatState) {
    this.positionsMissing = true
    return
  }
  this.discBlocker = this._discBlocker(options)
  this.discActive = false
  if(!this.discBlocker && this._updateDisc(options)) {
    this.discActive = true
    return
  }
  if(kept) {
    this.flatState = null
    this.positionsMissing = true
    return
  }
  if(this.sizeBuffer) this.sizeBuffer.update(1) // release the disc buffers while glyphs are in use
  if(this.lineColorBuffer) this.lineColorBuffer.update(1)
  this.discConst = null
  if(isFlatPositions(points)) points = unflattenPositions(points)

  //Text font
  var font = {
    family: options.font || 'normal',
    style: options.fontStyle || 'normal',
    weight: options.fontWeight || 'normal',
    variant: options.fontVariant || 'normal'
  }

  var alignment = options.alignment || [0,0]

  var alignmentX;
  var alignmentY;
  if (alignment.length === 2) {
    alignmentX = alignment[0]
    alignmentY = alignment[1]
  } else {
    alignmentX = []
    alignmentY = []
    for (var i = 0; i < alignment.length; ++i) {
      alignmentX[i] = alignment[i][0]
      alignmentY[i] = alignment[i][1]
    }
  }

  //Bounds
  var lowerBound = [ Infinity, Infinity, Infinity]
  var upperBound = [-Infinity,-Infinity,-Infinity]

  //Unpack options
  var glyphs     = options.glyph
  var colors     = options.color
  var sizes      = options.size
  var angles     = options.angle
  var lineColors = options.lineColor

  //Picking geometry
  var pickCounter = -1

  //First do pass to compute buffer sizes
  var triVertexCount  = 0
  var lineVertexCount = 0

  var numPoints = 0;

  if(points.length) {

    //Count number of points and buffer size
    numPoints = points.length

  count_loop:
    for(var i=0; i<numPoints; ++i) {
      var x = points[i]
      for(var j=0; j<3; ++j) {
        if(isNaN(x[j]) || !isFinite(x[j])) {
          continue count_loop
        }
      }

      var glyphData = get_glyphData(glyphs, i, font, this.pixelRatio)

      var glyphMesh   = glyphData.mesh
      var glyphLines  = glyphData.lines
      var glyphBounds = glyphData.bounds

      triVertexCount  += glyphMesh.cells.length * 3
      if(this.lineWidth > 0) lineVertexCount += glyphLines.edges.length * 2
    }
  }

  var vertexCount   = triVertexCount + lineVertexCount

  //Preallocate data
  var positionArray = pool.mallocFloat(3*vertexCount)
  var colorArray    = pool.mallocFloat(4*vertexCount)
  var glyphArray    = pool.mallocFloat(2*vertexCount)
  var idArray       = pool.mallocUint32(vertexCount)

  if(vertexCount > 0) {
    var triOffset  = 0
    var lineOffset = triVertexCount
    var color      = [0,0,0,1]
    var lineColor  = [0,0,0,1]

    var isColorArray      = isArrayOrTypedArray(colors)     && isArrayOrTypedArray(colors[0])
    var isLineColorArray  = isArrayOrTypedArray(lineColors) && isArrayOrTypedArray(lineColors[0])

  fill_loop:
    for(var i=0; i<numPoints; ++i) {
      //Increment pickCounter
      pickCounter += 1

      var x = points[i]
      for(var j=0; j<3; ++j) {
        if(isNaN(x[j]) || !isFinite(x[j])) {
          continue fill_loop
        }

        upperBound[j] = Math.max(upperBound[j], x[j])
        lowerBound[j] = Math.min(lowerBound[j], x[j])
      }

      var glyphData = get_glyphData(glyphs, i, font, this.pixelRatio)

      var glyphMesh   = glyphData.mesh
      var glyphLines  = glyphData.lines
      var glyphBounds = glyphData.bounds
      var glyphVisible = glyphData.visible

      //Get color
      if(!glyphVisible) color = [1,1,1,0]
      else if(isArrayOrTypedArray(colors)) {
        var c
        if(isColorArray) {
          if(i < colors.length) {
            c = colors[i]
          } else {
            c = [0,0,0,0]
          }
        } else {
          c = colors
        }

        if(c.length === 3) {
          for(var j=0; j<3; ++j) {
            color[j] = c[j]
          }
          color[3] = 1
        } else if(c.length === 4) {
          for(var j=0; j<4; ++j) {
            color[j] = c[j]
          }
          if(!this.hasAlpha && c[3] < 1) this.hasAlpha = true
        }
      } else {
        color[0] = color[1] = color[2] = 0
        color[3] = 1
      }


      //Get lineColor
      if(!glyphVisible) lineColor = [1,1,1,0]
      else if(isArrayOrTypedArray(lineColors)) {
        var c
        if(isLineColorArray) {
          if(i < lineColors.length) {
            c = lineColors[i]
          } else {
            c = [0,0,0,0]
          }
        } else {
          c = lineColors
        }

        if(c.length === 3) {
          for(var j=0; j<3; ++j) {
            lineColor[j] = c[j]
          }
          lineColor[j] = 1
        } else if(c.length === 4) {
          for(var j=0; j<4; ++j) {
            lineColor[j] = c[j]
          }
          if(!this.hasAlpha && c[3] < 1) this.hasAlpha = true
        }
      } else {
        lineColor[0] = lineColor[1] = lineColor[2] = 0
        lineColor[3] = 1
      }


      var size = 0.5
      if(!glyphVisible) size = 0.0
      else if(isArrayOrTypedArray(sizes)) {
        if(i < sizes.length) {
          size = +sizes[i]
        } else {
          size = 12
        }
      } else if(sizes) {
        size = +sizes
      } else if(this.useOrtho) {
        size = 12
      }


      var angle = 0
      if(isArrayOrTypedArray(angles)) {
        if(i < angles.length) {
          angle = +angles[i]
        } else {
          angle = 0
        }
      } else if(angles) {
        angle = +angles
      }

      //Loop through markers and append to buffers
      var cos = Math.cos(angle)
      var sin = Math.sin(angle)

      var x = points[i]
      for(var j=0; j<3; ++j) {
        upperBound[j] = Math.max(upperBound[j], x[j])
        lowerBound[j] = Math.min(lowerBound[j], x[j])
      }

      //Calculate text offset
      var textOffsetX = alignmentX
      var textOffsetY = alignmentY

      var textOffsetX = 0
      if(isArrayOrTypedArray(alignmentX)) {
        if(i < alignmentX.length) {
          textOffsetX = alignmentX[i]
        } else {
          textOffsetX = 0
        }
      } else if(alignmentX) {
        textOffsetX = alignmentX
      }

      var textOffsetY = 0
      if(isArrayOrTypedArray(alignmentY)) {
        if(i < alignmentY.length) {
          textOffsetY = alignmentY[i]
        } else {
          textOffsetY = 0
        }
      } else if(alignmentY) {
        textOffsetY = alignmentY
      }

      textOffsetX *= (textOffsetX > 0) ? (1 - glyphBounds[0][0]) :
                     (textOffsetX < 0) ? (1 + glyphBounds[1][0]) : 1;

      textOffsetY *= (textOffsetY > 0) ? (1 - glyphBounds[0][1]) :
                     (textOffsetY < 0) ? (1 + glyphBounds[1][1]) : 1;

      var textOffset = [textOffsetX, textOffsetY]

      //Write out inner marker
      var cells = glyphMesh.cells || []
      var verts = glyphMesh.positions || []

      for(var j=0; j<cells.length; ++j) {
        var cell = cells[j]
        for(var k=0; k<3; ++k) {
          for(var l=0; l<3; ++l) {
            positionArray[3*triOffset+l] = x[l]
          }
          for(var l=0; l<4; ++l) {
            colorArray[4*triOffset+l] = color[l]
          }
          idArray[triOffset] = pickCounter
          var p = verts[cell[k]]
          glyphArray[2*triOffset]   = size * (cos*p[0] - sin*p[1] + textOffset[0])
          glyphArray[2*triOffset+1] = size * (sin*p[0] + cos*p[1] + textOffset[1])
          triOffset += 1
        }
      }

      var cells = this.lineWidth > 0 ? glyphLines.edges : []
      var verts = glyphLines.positions

      for(var j=0; j<cells.length; ++j) {
        var cell = cells[j]
        for(var k=0; k<2; ++k) {
          for(var l=0; l<3; ++l) {
            positionArray[3*lineOffset+l] = x[l]
          }
          for(var l=0; l<4; ++l) {
            colorArray[4*lineOffset+l] = lineColor[l]
          }
          idArray[lineOffset] = pickCounter
          var p = verts[cell[k]]
          glyphArray[2*lineOffset]   = size * (cos*p[0] - sin*p[1] + textOffset[0])
          glyphArray[2*lineOffset+1] = size * (sin*p[0] + cos*p[1] + textOffset[1])
          lineOffset += 1
        }
      }

    }



  }

  //Update bounds
  this.bounds = points.bounds || [lowerBound, upperBound]

  //Save points
  this.points = points

  //Save number of points
  this.pointCount = points.length

  //Update vertex counts
  this.vertexCount      = triVertexCount
  this.lineVertexCount  = lineVertexCount

  this.pointBuffer.update(positionArray)
  this.colorBuffer.update(colorArray)
  this.glyphBuffer.update(glyphArray)
  //this.idBuffer.update(new Uint32Array(idArray))
  this.idBuffer.update(idArray)

  pool.free(positionArray)
  pool.free(colorArray)
  pool.free(glyphArray)
  pool.free(idArray)
}

proto.dispose = function() {
  //Shaders
  this.shader.dispose()
  this.orthoShader.dispose()
  this.pickPerspectiveShader.dispose()
  this.pickOrthoShader.dispose()

  //Vertex array
  this.vao.dispose()
  if(this.discSet) {
    for(var k in this.discSet) {
      this.discSet[k].shader.dispose()
      this.discSet[k].pickShader.dispose()
      this.discSet[k].vao.dispose()
      if(this.discSet[k].lod) {
        this.discSet[k].lod.vao.dispose()
        this.discSet[k].lod.elements.dispose()
      }
    }
    this.sizeBuffer.dispose()
    if(this.lineColorBuffer) this.lineColorBuffer.dispose()
  }

  //Buffers
  this.pointBuffer.dispose()
  this.colorBuffer.dispose()
  this.glyphBuffer.dispose()
  this.idBuffer.dispose()
}

function createPointCloud(options) {
  var gl = options.gl

  var shader                = shaders.createPerspective(gl)
  var orthoShader           = shaders.createOrtho(gl)
  var projectShader         = shaders.createProject(gl)
  var pickPerspectiveShader = shaders.createPickPerspective(gl)
  var pickOrthoShader       = shaders.createPickOrtho(gl)
  var pickProjectShader     = shaders.createPickProject(gl)

  var pointBuffer = createBuffer(gl)
  var colorBuffer = createBuffer(gl)
  var glyphBuffer = createBuffer(gl)
  var idBuffer    = createBuffer(gl)
  var vao = createVAO(gl, [
    {
      buffer: pointBuffer,
      size: 3,
      type: gl.FLOAT
    },
    {
      buffer: colorBuffer,
      size: 4,
      type: gl.FLOAT
    },
    {
      buffer: glyphBuffer,
      size: 2,
      type: gl.FLOAT
    },
    {
      buffer: idBuffer,
      size: 4,
      type: gl.UNSIGNED_BYTE,
      normalized: true
    }
  ])

  var pointCloud = new PointCloud(
    gl,
    shader,
    orthoShader,
    projectShader,
    pointBuffer,
    colorBuffer,
    glyphBuffer,
    idBuffer,
    vao,
    pickPerspectiveShader,
    pickOrthoShader,
    pickProjectShader)

  pointCloud.update(options)

  return pointCloud
}
