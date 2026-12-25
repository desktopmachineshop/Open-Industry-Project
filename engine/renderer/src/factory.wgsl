struct Camera {
    vp: mat4x4f,
    cull: u32,
    manual_srgb: u32,
    shadows: u32,
    grid: f32,
    eye: vec4f,
    environment: vec4f,
    raster: vec4f,
    light_vp: mat4x4f,
}
struct Instance {
    model: mat4x4f,
    color: vec4f,
}
struct Material {
    albedo: u32,
    lighting: u32,
    flags: u32,
    intensity: u32,
}
@group(0) @binding(0) var<uniform> camera: Camera;
@group(0) @binding(7) var maps: texture_2d_array<f32>;
@group(0) @binding(8) var tiles: sampler;

@group(0) @binding(9) var shadow_map: texture_depth_2d;
@group(0) @binding(10) var shadow_sampler: sampler_comparison;
@group(0) @binding(12) var rollers: texture_2d<u32>;

@vertex
fn caster(@location(0) pos: vec3f, row: Row) -> @builtin(position) vec4f {
    return submitted(camera.vp * (instance_of(row).model * vec4f(pos,1)),row);
}

fn visibility(world: vec3f, normal: vec3f) -> f32 {
    let clip = camera.light_vp * vec4f(world, 1.);
    let projected = clip.xyz / clip.w;
    let uv = projected.xy * vec2f(.5,-.5) + vec2f(.5);
    if (any(uv < vec2f(0)) || any(uv > vec2f(1)) || projected.z < 0. || projected.z > 1.) {
        return 1.;
    }
    // Follow the receiver plane across the filter. The sunlight camera spans
    // 2r across and 4r in depth, so dz/du scales the projected normal ratio
    // by 2 * (1/4)^2. Limit extrapolation at grazing angles.
    let n = (camera.light_vp * vec4f(normal, 0.)).xyz;
    let slope = clamp(vec2f(.125,-.125) * n.xy / max(-n.z, 1e-8), vec2f(-3.), vec2f(3.));
    let texel = 1. / f32(textureDimensions(shadow_map).x);
    // A bilinear tap can compare a texel centre one texel away on either axis.
    let footprint = texel * (abs(slope.x) + abs(slope.y));
    let depth = projected.z - .07 * texel;
    var light = 0.;
    for (var i = -1; i <= 1; i++) {
        for (var j = -1; j <= 1; j++) {
            let offset = vec2f(f32(i),f32(j)) * (1.5 * texel);
            let bias = max(0., footprint - dot(offset, slope));
            light += textureSampleCompareLevel(shadow_map, shadow_sampler, uv + offset, depth - bias);
        }
    }
    return .17 + .83 * light / 9.;
}

const FILM = 0x80000000u;
struct Surface {
    @builtin(position) pos: vec4f,
    // On thin roller faces the pixel centre may be outside the triangle.
    // Sample the normal inside the covered area to keep highlights stable.
    @location(0) @interpolate(perspective, centroid) normal: vec3f,
    @location(1) color: vec4f,
    @location(2) world: vec3f,
    @location(3) uv: vec4f,
    @location(4) @interpolate(flat) layers: vec3u,
    @location(5) @interpolate(flat) light: f32,
    @location(6) coord: vec3f,
}

@vertex
fn vertex(@location(0) pos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f,
          @location(3) light_uv: vec2f, @location(4) tint: vec4f, row: Row) -> Surface {
    return surface_at(pos,normal,uv,light_uv,tint,row,false);
}

// At a shallow angle the next roller hides the bottom of the projected
// diameter. As the pitch becomes subpixel, shade the middle of the exposed
// strip. Keep silhouettes, bearings and the view along the axle.
fn roller_normal(pos: vec3f, normal: vec3f, m: mat4x4f) -> vec4f {
    let eye = camera.eye.xyz - m[3].xyz * camera.eye.w;
    let radial = vec2f(dot(m[0].xyz,eye),dot(m[1].xyz,eye));
    let rr = dot(radial,radial);
    let y = radial.y * radial.y;
    if (y > .3*rr || y < .0036*rr || normal.y*sign(radial.y) <= .25) {
        return vec4f(normal,0.);
    }
    let dir = radial * inverseSqrt(max(rr,1e-12));
    let slope = abs(dir.y);
    let scale = dot(m[0].xyz,m[0].xyz);
    let facing = rr / max(1e-12,dot(eye,eye)*scale);
    let focal = .5 * camera.raster.y * length(vec3f(camera.vp[0].y,camera.vp[1].y,camera.vp[2].y));
    let radius = sqrt(dot(pos.xy,pos.xy)*scale) * focal / max(.001,(camera.vp*m[3]).w);
    let top = smoothstep(.25,.5,normal.y*sign(dir.y));
    let angle = smoothstep(.06,.10,slope) * (1.-smoothstep(.4,.54,slope));
    // Resolve individual highlights once the pitch covers about two pixels.
    let blend = top * angle * smoothstep(.4,.75,facing) * (1.-smoothstep(.2,.5,max(.18,slope)*radius));
    // Approximate half a roller pitch by 1.75 radii.
    let h = (1.-min(1.,1.75*slope)) * sign(dir.x*dir.y);
    let mean = dir * sqrt(1.-h*h) + vec2f(-dir.y,dir.x)*h;
    // Steeper views expose a wider range of normals on each cylinder.
    return vec4f(mix(normal.xy,mean,blend),normal.z,blend*(.6+slope));
}

fn surface_at(pos: vec3f, normal: vec3f, uv: vec2f, light_uv: vec2f, tint: vec4f, row: Row, mirror: bool) -> Surface {
    let item = instance_of(row);
    let mat = material_of(row);
    let m = item.model;
    let world = m * vec4f(pos,1);
    let cofactor = mat3x3f(cross(m[1].xyz,m[2].xyz),cross(m[2].xyz,m[0].xyz),cross(m[0].xyz,m[1].xyz));
    let color = select(item.color, item.color * tint, (mat.flags & 1u) != 0u);
    var adjusted = vec4f(normal,0.);
    var texcoord = uv;
    var maps_used = mat.albedo;
    var light = mat.lighting;
    var intensity = bitcast<f32>(mat.intensity);
    if ((mat.flags & 256u) != 0u) {
        texcoord = uv * unpack2x16float(mat.lighting) + unpack2x16float(mat.intensity);
        // Only single-map UV materials can carry a signed rate in the high bytes.
        if ((mat.flags & 0x18000000u) == 0x10000000u) {
            let rate = f32(bitcast<i32>(mat.albedo) >> 8u) / 65536.;
            texcoord.x += fract(rate * camera.raster.w);
            maps_used = mat.albedo & 255u;
        }
        light = 0u;
        intensity = 1.;
    }
    var coord = vec3f(0);
    if ((mat.flags & FILM) != 0u && intensity > 0.) {
        let size = vec3f(length(m[0].xyz), length(m[1].xyz), length(m[2].xyz));
        // Unwrap the four faces into one continuous turn in metres.
        let turns = dot(uv, size.xz) / max(.0001, 2. * (size.x + size.z));
        coord = vec3f((pos.y + .5) * size.y, .2 * turns, size.y);
        texcoord = vec2f(light_uv.x, mix(size.x, size.z, light_uv.y));
    } else if ((mat.flags & 0x08000000u) != 0u) {
        let scale = unpack2x16float(mat.lighting);
        coord = select(pos,world.xyz,(mat.flags & 0x10000000u) != 0u) * scale.x;
        // A roller bank carries one inverse rotation in place of its UV offset.
        // Rotate the local sampling coordinates, keeping the axle and silhouette fixed.
        if (scale.y == 0.) {
            var rotation = mat.intensity;
            if ((mat.lighting >> 16u) == 0x8000u && (mat.flags & 0x10000000u) == 0u) {
                let cell = vec2i(i32(mat.intensity & 1023u), i32(mat.intensity >> 10u));
                rotation = textureLoad(rollers, cell, 0).x;
                // A plain roller may have no bearing tint. Select the long
                // tube by its outward radial normals, excluding flats and caps.
                let radius2 = dot(pos.xy,pos.xy);
                let radial = dot(pos.xy,normal.xy);
                if (!mirror && pos.z*pos.z > radius2 && radial > 0. && radial*radial > .98*radius2) {
                    adjusted = roller_normal(pos,normal,m);
                }
            }
            let phase = unpack2x16float(rotation) + vec2f(1.,0.);
            let turn = mat2x2f(phase, vec2f(-phase.y,phase.x));
            coord = vec3f(turn * coord.xy, coord.z);
        }
    }
    var clip: vec4f;
    if (mirror) {
        clip = reflected_position(world.xyz);
    } else {
        clip = submitted(camera.vp * world,row);
    }
    // Tint can only reduce alpha. Clip a hidden instance as a whole,
    // leaving partial vertex coverage to the cutout pass.
    if ((mat.flags & 128u) == 0u && item.color.a < .49) { clip = vec4f(2.,2.,2.,1.); }
    // Tiled rollers have no light map. Carry the filter weight in their
    // unused second UV set on both direct and indirect draws.
    let detail = select(light_uv,vec2f(adjusted.w,0.),light == 0u);
    return Surface(clip, cofactor * adjusted.xyz, color, world.xyz,
        vec4f(texcoord, detail), vec3u(maps_used,light,mat.flags), intensity, coord);
}

// AgX with a contrast and saturation grade. Combine the conversion to
// Rec. 2020 and the inset matrix before applying the logarithmic curve.
fn agx(c: vec3f) -> vec3f {
    let wide = mat3x3f(vec3f(.627404,.069097,.0163916),vec3f(.329283,.91954,.0880132),vec3f(.0433136,.0113612,.895595));
    let inset = mat3x3f(vec3f(.856627,.137319,.111898),vec3f(.095121,.761242,.076799),vec3f(.048252,.101439,.811302));
    let outset = mat3x3f(vec3f(1.127101,-.14133,-.14133),vec3f(-.110607,1.157824,-.110607),vec3f(-.016494,-.016494,1.251936));
    let narrow = mat3x3f(vec3f(1.660491,-.12455,-.018151),vec3f(-.587641,1.1329,-.100579),vec3f(-.07285,-.00835,1.11873));
    let ev = log2(max(vec3f(1e-8), (inset*wide)*(c*2.3)));
    let x = saturate((ev+12.47393)/16.5);
    let base = (((((15.5*x - 40.14)*x + 31.96)*x - 6.868)*x + .4298)*x + .1191)*x - .00232;
    // The steeper curve keeps blacks down at the higher exposure.
    let steep = pow(max(base,vec3f(0)),vec3f(1.22));
    let curve = mix(vec3f(dot(steep,vec3f(.2126,.7152,.0722))),steep,1.12);
    return saturate(narrow * pow(max(outset * curve,vec3f(0)),vec3f(2.2)));
}

// Antialias in world space and fade subpixel divisions before they alias.
fn rules(p: vec2f, footprint: vec2f, spacing: f32) -> f32 {
    let dist = abs(fract(p / spacing + 0.5) - 0.5) * spacing;
    let coverage = saturate(1. - dist / footprint) * (1. - smoothstep(vec2f(.08), vec2f(.25), footprint / spacing));
    return max(coverage.x, coverage.y);
}

fn from_linear(v: vec3f) -> vec3f {
    let high = 1.055 * pow(max(v, vec3f(0)),vec3f(1.0/2.4)) - 0.055;
    return select(high, 12.92 * v, v <= vec3f(0.0031308));
}

fn safe_unit(v: vec3f) -> vec3f {
    return v * inverseSqrt(max(dot(v, v), 1e-20));
}

// Direct GGX reflection from a finite light, including Schlick masking.
fn specular(normal: vec3f, eye: vec3f, light: vec3f, f0: vec3f, rough: f32) -> vec3f {
    let h = safe_unit(eye + light);
    let nh = saturate(dot(normal,h));
    let nv = saturate(dot(normal,eye));
    let nl = saturate(dot(normal,light));
    let a2 = max(.0025,rough*rough*rough*rough);
    let d = nh * nh * (a2 - 1.) + 1.;
    let k = (rough+1.)*(rough+1.)*.125;
    let f = f0 + (1. - f0) * pow(1. - saturate(dot(h, eye)), 5.);
    return f * (.079577 * a2 / (d*d*(nv*(1.-k)+k)*(nl*(1.-k)+k)));
}

// Analytic GGX split-sum DFG fit for indirect Fresnel and multi-scattering
// energy compensation without a lookup texture.
fn env_brdf(rough: f32, nv: f32) -> vec2f {
    let r = rough * vec4f(-1., -.0275, -.572, .022) + vec4f(1., .0425, 1.04, -.04);
    let a004 = min(r.x * r.x, exp2(-9.28 * nv)) * r.x + r.y;
    return max(vec2f(0.), vec2f(-1.04, 1.04) * a004 + r.zw);
}

// Coloured multi-bounce AO keeps bright painted cavities from crushing grey.
fn multi_bounce_ao(ao: f32, albedo: vec3f) -> vec3f {
    let a = 2.0404 * albedo - .3324;
    let b = -4.7951 * albedo + .6417;
    let c = 2.7552 * albedo + .6903;
    return saturate(max(vec3f(ao), ((ao * a + b) * ao + c) * ao));
}

fn specular_occlusion(nv: f32, ao: f32, rough: f32) -> f32 {
    return saturate(pow(nv + ao, exp2(-16. * rough - 1.)) - 1. + ao);
}

// Match dielectric dome reflections to the 1/PI diffuse sky while keeping
// overhead fixtures crisp on curved paint and preserving calibrated steel.
fn room_radiance(normal: vec3f, eye: vec3f, rough: f32, metal: f32) -> vec3f {
    let r = reflect(-eye,normal);
    let horizon = .07 + rough * .82;
    let sky = mix(vec3f(.323,.301,.257),vec3f(.524,.595,.681),smoothstep(-horizon,horizon,r.y));
    // Eight ceiling fixtures in each of two rings. Fold the azimuth to the closest pair.
    let first = max(abs(r.x), abs(r.z)) * .924 + min(abs(r.x), abs(r.z)) * .383;
    let alignment = max(.743*first+.669*r.y,.375*first+.927*r.y);
    let blur = .005 + rough*rough*.23;
    let lamps = vec3f(.018 / blur * smoothstep(1.-blur,1.,alignment));
    return sky * mix(.31831, .82, metal) + lamps * mix(.55, .82, metal);
}

fn projected_tile(point: vec3f, dx: vec3f, dy: vec3f, layer: u32) -> vec4f {
    let face = safe_unit(cross(dx,dy));
    let w = abs(face);
    let y = textureSampleGrad(maps,tiles,point.xz,layer,dx.xz,dy.xz);
    let x = textureSampleGrad(maps,tiles,point.zy,layer,dx.zy,dy.zy);
    let z = textureSampleGrad(maps,tiles,point.xy,layer,dx.xy,dy.xy);
    return (x*w.x + y*w.y + z*w.z) / max(1e-8,w.x+w.y+w.z);
}

fn tangent_normal(n: vec3f, bump: vec3f, dx: vec3f, dy: vec3f, u: vec2f, v: vec2f) -> vec3f {
    let a = cross(dy, n);
    let b = cross(n, dx);
    let t = a*u.x + b*v.x;
    let s = a*u.y + b*v.y;
    let weight = inverseSqrt(max(max(dot(t,t),dot(s,s)),1e-14));
    return safe_unit((t*bump.x + s*bump.y)*weight + n*bump.z);
}

fn slab_finish(p: Surface, tile: vec3f, du: vec2f, dv: vec2f) -> vec4f {
    // Reuse the tile at a second scale for aggregate. The wider pattern,
    // expansion joints and cloud stay anchored to the building grid.
    let fine = textureSampleGrad(maps,tiles,p.uv.xy*5.37,p.layers.x & 255u,du*5.37,dv*5.37).rgb;
    var grain = vec4f(.60,.58,.54,1.);
    if (p.layers.y > 0u) { grain = slab(p.uv.xy,du,dv,p.layers.y); }
    return vec4f(mix(tile,fine,.71)*p.color.rgb*grain.rgb, grain.a);
}

fn slab(uv: vec2f, du: vec2f, dv: vec2f, layer: u32) -> vec4f {
    let p = uv * 10.;
    let turn = mat2x2f(vec2f(.86782,.49688), vec2f(-.49688,.86782));
    let a = textureSampleGrad(maps,tiles,p/37.,layer,du*10./37.,dv*10./37.);
    let b = textureSampleGrad(maps,tiles,turn*p/23.,layer,turn*du*10./23.,turn*dv*10./23.);
    let cloud = from_linear(vec3f(a.r,b.r,0));
    let w = max(vec2f(.0001), 10.*(abs(du)+abs(dv)));
    let d = abs(fract(p/5. + .5) - .5)*5.;
    let seam = saturate((.008 - d)/w + .5) * min(vec2f(1), .016/w);
    let mask = max(seam.x,seam.y);
    let shade = 4. * cloud.x * cloud.y;
    let gloss = (.2 + 1.2*smoothstep(.55,1.35,shade))*(1.-mask);
    return vec4f(vec3f(shade * (1. - .5*mask)),gloss);
}

// One spiral turn per 20 cm. Fade creases and seams once they become subpixel.
fn plies(p: Surface, fw: f32) -> f32 {
    let h = p.coord.x;
    let height = p.coord.z;
    let seam = .2 * abs(fract((h - p.coord.y) / .2 + .5) - .5);
    let cord = (1. - smoothstep(.006-fw, .006+fw, seam)) * (1. - smoothstep(.016,.05,fw));
    let base = 1. - smoothstep(.27,.33,h);
    let top = smoothstep(height-.23,height-.17,h);
    let rim = 1. - smoothstep(.012-fw,.012+fw,min(h,height-h));
    let corner = 1. - smoothstep(0.,.04,min(p.uv.x,1.-p.uv.x)*p.uv.y);
    return 1. + .6*cord + .35*base + .25*top + .8*rim + .4*corner;
}

fn film_light(p: Surface, n: vec3f, view: vec3f, fw: f32, lit: vec3f) -> vec4f {
    let cosine = clamp(abs(dot(n,view)),.12,1.);
    let depth = select(1., plies(p,fw), p.light > 0.) * (.6 + .4 / cosine);
    let opacity = 1. - pow(max(1. - p.color.a,.001), depth);
    let fresnel = .04 + .96 * pow(1. - cosine,5.);
    let r = reflect(-view,n);
    let sky = vec3f(.201,.229,.262);
    let ambient = mix(vec3f(.118,.108,.093), sky, smoothstep(-.2,.5,r.y));
    let angles = (asin(clamp(r.y,-1.,1.)) - vec2f(.73304,1.18682)) * 20.;
    let rings = exp(-angles * angles);
    let fixtures = (rings.x + rings.y) * pow(max(cos(8.*atan2(r.x,r.z+1e-8)),0.),24.);
    let reflection = (ambient + sky * 6. * fixtures) * fresnel * camera.environment.x;
    let alpha = clamp(opacity + (1.-opacity) * dot(reflection,vec3f(.2126,.7152,.0722)),.02,.98);
    let emissive = select(vec3f(.008,.011,.013),vec3f(0),p.light > 0.);
    return vec4f(lit + emissive + reflection / alpha,alpha);
}

@fragment
fn solid(p: Surface, @builtin(front_facing) front: bool) -> ViewPixel {
    return shade_material(p,front,false,false);
}

@fragment
fn shade(p: Surface, @builtin(front_facing) front: bool) -> ViewPixel {
    return shade_material(p,front,false,true);
}

@fragment
fn translucent(p: Surface, @builtin(front_facing) front: bool) -> ViewPixel {
    return shade_material(p,front,(p.layers.z & FILM) != 0u,true);
}

fn shade_material(p: Surface, front: bool, film: bool, mask: bool) -> ViewPixel {
    let c = radiance(p,front,film,mask,false);
    return view_pixel(display_dithered(c.rgb,c.a,p.pos.xy),p.pos);
}

// Where to sample a texture that holds one texel per module of a printed code.
// The middle of a texel gives the module's own value. The blend into the next
// one is a screen pixel wide, so an edge is as sharp close up as at a distance.
fn module_point(uv: vec2f, du: vec2f, dv: vec2f) -> vec2f {
    let size = vec2f(textureDimensions(maps).xy);
    let at = uv*size;
    let seam = floor(at + .5);
    let pixel = clamp((abs(du) + abs(dv))*size, vec2f(1e-6), vec2f(1.));
    return (seam + clamp((at - seam)/pixel, vec2f(-.5), vec2f(.5)))/size;
}

// Keep the reflected image linear. It receives exposure once, with the slab.
fn radiance(p: Surface, front: bool, film: bool, mask: bool, mirror: bool) -> vec4f {
    let dx = dpdx(p.world);
    let dy = dpdy(p.world);
    let du = dpdx(p.uv.xy);
    let dv = dpdy(p.uv.xy);
    let light_du = dpdx(p.uv.zw);
    let light_dv = dpdy(p.uv.zw);
    let face = select(1.,-1.,mirror)*cross(dy,dx);
    // Differentiate the interpolated normal before cutouts. The fallback face
    // already uses derivatives and cannot be differentiated again.
    let vertex_n = safe_unit(p.normal);
    let nx = dpdx(vertex_n);
    let ny = dpdy(vertex_n);
    let spread = dot(nx,nx) + dot(ny,ny);
    var n = select(safe_unit(face), select(-vertex_n, vertex_n, front), dot(p.normal,p.normal) > 1e-14);
    let flags = p.layers.z;
    let layer = p.layers.x & 255u;
    let packed = (flags & 0x04000000u) != 0u;
    let floor_tile = (flags & 2u) != 0u;
    var eye = camera.eye.xyz;
    if (mirror) { eye.y = 2.*camera.environment.y - eye.y; }
    let view = safe_unit(eye - p.world*camera.eye.w);
    let tx = dpdx(p.coord);
    let ty = dpdy(p.coord);
    let fw = max(1e-6, abs(tx.x) + abs(ty.x));
    if (film && p.light > 0.) {
        let wrinkle = .12 * (1. - smoothstep(.004,.012,fw)) *
            (.6 * sin(p.coord.x * 89.75979 + p.coord.y * 31.41593)
             + .4 * sin(p.coord.x * 202.6834 - p.coord.y * 62.83185 + 1.7));
        n = safe_unit(n + vec3f(0.,wrinkle,0.));
    }
    var tile = vec4f(1.);
    if ((flags & 0x08000000u) != 0u) {
        tile = projected_tile(p.coord, tx, ty, layer);
    } else if (layer > 0u) {
        var at = p.uv.xy;
        if (!packed && (flags & 0x10000000u) == 0u && (flags & 0x2000u) != 0u) { at = module_point(at,du,dv); }
        tile = textureSampleGrad(maps,tiles,at,layer,du,dv);
    }
    if (mask && (((flags & 32u) != 0u && !front) || ((flags & 64u) != 0u && front) ||
        ((flags & 128u) == 0u && tile.a * p.color.a < 0.49))) { discard; }
    var albedo = tile.rgb * p.color.rgb;
    if (floor_tile) { albedo = slab_finish(p,tile.rgb,du,dv).rgb; }
    let normal_id = (p.layers.x >> 8u) & 255u;
    if (normal_id != 0u) {
        let bump = from_linear(textureSampleGrad(maps,tiles,p.uv.xy,normal_id,du,dv).rgb);
        n = tangent_normal(n,bump*2.-1.,dx,dy,du,dv);
    }
    var key = max(dot(n,main_light),0.);
    if (camera.shadows != 0u && (flags & 16u) != 0u && key > 0.) {
        key *= visibility(p.world, n);
    }
    let lights = lighting(n,key);
    var lit = albedo * lights.diffuse * .31831;
    if ((packed && !floor_tile) || film) {
        var metal = f32((flags >> 10u) & 255u) / 255.;
        var rough = f32((flags >> 18u) & 255u) / 255.;
        if (film) { rough = select(.06,.18,p.light > 0.); }
        var ao = 1.;
        let orm_id = (p.layers.x >> 16u) & 255u;
        if (orm_id != 0u) {
            let orm = from_linear(textureSampleGrad(maps,tiles,p.uv.xy,orm_id,du,dv).rgb);
            rough *= orm.g;
            metal *= orm.b;
            ao = orm.r;
        }
        // A specular highlight smaller than a mirror texel flickers under motion.
        if (mirror) {
            rough = max(.45,rough);
        } else {
            // A one-pixel box has variance 1/12 per axis. Add twice the
            // normal variance to GGX alpha squared, capped at grazing angles.
            let alpha = rough * rough;
            // The filtered normal loses the derivative of the curved surface.
            let roller = select(0.,saturate(p.uv.z),p.layers.y == 0u);
            let variance = mix(min(.08, spread / 6.),.2,roller);
            rough = sqrt(sqrt(min(1., alpha * alpha + variance)));
        }
        let base = mix(vec3f(.04),albedo,metal);
        let nv = saturate(dot(n,view));
        let dfg = env_brdf(rough,nv);
        let ess = dfg.x + dfg.y;
        let ems = max(0.,1. - ess);
        let f_avg = base + (1. - base) * .047619;
        let fss_ess = base * dfg.x + vec3f(dfg.y);
        let spec_env = fss_ess + fss_ess * f_avg * ems / max(vec3f(1e-4), 1. - f_avg * ems);
        let energy_comp = 1. + base * (1. / max(ess, .1) - 1.);
        var indirect_ao = vec3f(1.);
        var direct_ao = 1.;
        var spec_ao = 1.;
        if (ao < .999) {
            indirect_ao = multi_bounce_ao(ao,albedo);
            let nl = max(key,max(dot(n,fill_light),0.));
            direct_ao = saturate(nl + 2. * ao * ao - 1.);
            spec_ao = specular_occlusion(nv,ao,rough);
        }
        let diffuse_energy = select(1. - spec_env, vec3f(1.), film);
        let indirect_diffuse = lights.sky * indirect_ao * diffuse_energy;
        let direct_diffuse = (lights.key + lights.fill) * direct_ao;
        lit = albedo * (indirect_diffuse + direct_diffuse) * ((1. - metal) * .31831);
        lit += (lights.key * specular(n,view,main_light,base,rough)
              + lights.fill * specular(n,view,fill_light,base,rough)) * (energy_comp * direct_ao);
        if (!film) {
            lit += room_radiance(n,view,rough,metal) * (spec_env * spec_ao);
        }
    }
    if (p.layers.y > 0u && !floor_tile) {
        let baked = textureSampleGrad(maps,tiles,p.uv.zw,p.layers.y,light_du,light_dv);
        lit = albedo * baked.rgb * p.light * .31831;
    }
    lit *= camera.environment.x;
    let emission = p.layers.x >> 24u;
    if (emission != 0u) { lit += textureSampleGrad(maps,tiles,p.uv.xy,emission,du,dv).rgb; }
    if ((flags & 4u) != 0u) { lit = albedo; }
    if ((flags & 0x40000000u) != 0u) { lit += p.color.rgb; }
    if (film) {
        return film_light(p,n,view,fw,lit);
    }
    var alpha = select(1.,p.color.a*tile.a,(flags & 128u) != 0u);
    return vec4f(lit,alpha);
}

fn display(lit:vec3f,alpha:f32) -> vec4f {
    let linear = agx(lit);
    if (camera.manual_srgb == 0u) { return vec4f(linear,alpha); }
    let high = 1.055 * pow(linear,vec3f(1.0/2.4)) - 0.055;
    return vec4f(select(high, 12.92 * linear, linear <= vec3f(0.0031308)),alpha);
}

// Static screen-space dither breaks 8-bit gradient banding without temporal
// flicker and keeps pure black and transparent pixels untouched.
fn dither(pos: vec2f) -> f32 {
    return fract(52.9829189 * fract(dot(pos, vec2f(.06711056, .00583715)))) - .5;
}

fn display_dithered(lit: vec3f, alpha: f32, pos: vec2f) -> vec4f {
    let linear = agx(lit);
    let noise = select(0., dither(pos) / 255., alpha > .004 && any(linear > vec3f(0.)));
    if (camera.manual_srgb == 0u) {
        let s = sqrt(linear);
        let step = max(vec3f(1. / 12.92), 2.275 * s * (.6 + .4 * s));
        return vec4f(saturate(linear + step * noise), alpha);
    }
    let high = 1.055 * pow(linear,vec3f(1.0/2.4)) - 0.055;
    let srgb = select(high, 12.92 * linear, linear <= vec3f(0.0031308));
    return vec4f(saturate(srgb + vec3f(noise)), alpha);
}

struct Plain {
    @builtin(position) pos:vec4f,
    @location(0) @interpolate(flat) rgb:vec3f,
}
@vertex
fn plain_vertex(@location(0) pos: vec3f, row: Row) -> Plain {
    let item = instance_of(row);
    let clip = submitted(camera.vp * (item.model * vec4f(pos,1.)),row);
    return Plain(select(vec4f(2,2,2,1),clip,item.color.a >= .49),item.color.rgb);
}
@fragment
fn plain_shade(p:Plain) -> ViewPixel {
    return view_pixel(display(p.rgb,1.),p.pos);
}

@vertex
fn depth_vertex(@location(0) pos: vec3f, row: Row) -> @builtin(position) vec4f {
    let item = instance_of(row);
    let clip = submitted(camera.vp * (item.model * vec4f(pos, 1.)), row);
    return select(vec4f(2., 2., 2., 1.), clip, item.color.a >= .49);
}

// Perspective projection puts view-axis distance in clip.w (= 1 / pos.w).
// Pack 1/16 mm big-endian into RGB (0..1048 m), with alpha 1 for a hit.
fn pack_depth(pos: vec4f) -> ViewPixel {
    let d = 1. / max(pos.w, 1e-8);
    let q = u32(clamp(floor(d * 16000. + .5), 0., 16777215.));
    let c = vec4f(f32((q >> 16u) & 255u), f32((q >> 8u) & 255u), f32(q & 255u), 255.) / 255.;
    return view_pixel(c, pos);
}

@fragment
fn depth_solid(@builtin(position) pos: vec4f) -> ViewPixel {
    return pack_depth(pos);
}

struct DepthMask {
    @builtin(position) pos: vec4f,
    @location(0) uv: vec2f,
    @location(1) coord: vec3f,
    @location(2) alpha: f32,
    @location(3) @interpolate(flat) flags: u32,
    @location(4) @interpolate(flat) layer: u32,
}

@vertex
fn depth_mask_vertex(
    @location(0) pos: vec3f,
    @location(2) uv: vec2f,
    @location(4) tint: vec4f,
    row: Row,
) -> DepthMask {
    let item = instance_of(row);
    let mat = material_of(row);
    let world = item.model * vec4f(pos, 1.);
    var texcoord = uv;
    let layer = mat.albedo & 255u;
    if ((mat.flags & 256u) != 0u) {
        texcoord = uv * unpack2x16float(mat.lighting) + unpack2x16float(mat.intensity);
        if ((mat.flags & 0x18000000u) == 0x10000000u) {
            let rate = f32(bitcast<i32>(mat.albedo) >> 8u) / 65536.;
            texcoord.x += fract(rate * camera.raster.w);
        }
    }
    var coord = vec3f(0.);
    if ((mat.flags & 0x08000000u) != 0u) {
        let scale = unpack2x16float(mat.lighting);
        coord = select(pos, world.xyz, (mat.flags & 0x10000000u) != 0u) * scale.x;
    }
    var clip = submitted(camera.vp * world, row);
    if (item.color.a < .49) { clip = vec4f(2., 2., 2., 1.); }
    let alpha = select(item.color.a, item.color.a * tint.a, (mat.flags & 1u) != 0u);
    return DepthMask(clip, texcoord, coord, alpha, mat.flags, layer);
}

@fragment
fn depth_mask(p: DepthMask, @builtin(front_facing) front: bool) -> ViewPixel {
    let du = dpdx(p.uv);
    let dv = dpdy(p.uv);
    let tx = dpdx(p.coord);
    let ty = dpdy(p.coord);
    var alpha = p.alpha;
    if ((p.flags & 0x08000000u) != 0u) {
        alpha *= projected_tile(p.coord, tx, ty, p.layer).a;
    } else if (p.layer > 0u) {
        alpha *= textureSampleGrad(maps, tiles, p.uv, p.layer, du, dv).a;
    }
    if (((p.flags & 32u) != 0u && !front) || ((p.flags & 64u) != 0u && front) || alpha < .49) {
        discard;
    }
    return pack_depth(p.pos);
}
