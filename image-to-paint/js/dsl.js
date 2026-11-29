// Text-to-code .brush DSL parser, validator, serializer, and sample scripts (zero eval).

export function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

export function normalizeHex(color) {
  const raw = String(color || "").trim();
  const m = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(raw);
  if (!m) throw new Error(`Invalid hex color: ${color}`);
  let digits = m[1];
  if (digits.length === 3) {
    digits = digits.split("").map((c) => c + c).join("");
  }
  return `#${digits.toUpperCase()}`;
}

export function rgbToHex(r, g, b) {
  const toHex = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`.toUpperCase();
}

export function hexToRgb(hex) {
  const clean = hex.replace("#", "");
  return {
    r: parseInt(clean.slice(0, 2), 16) || 0,
    g: parseInt(clean.slice(2, 4), 16) || 0,
    b: parseInt(clean.slice(4, 6), 16) || 0,
  };
}

export function sampleBezier(points, steps = 20) {
  if (points.length === 3) {
    const [p0, p1, p2] = points;
    const out = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const mt = 1 - t;
      out.push({
        x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
        y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y,
      });
    }
    return out;
  }
  if (points.length === 4) {
    const [p0, p1, p2, p3] = points;
    const out = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const mt = 1 - t;
      const mt2 = mt * mt;
      const t2 = t * t;
      out.push({
        x: mt2 * mt * p0.x + 3 * mt2 * t * p1.x + 3 * mt * t2 * p2.x + t2 * t * p3.x,
        y: mt2 * mt * p0.y + 3 * mt2 * t * p1.y + 3 * mt * t2 * p2.y + t2 * t * p3.y,
      });
    }
    return out;
  }
  return points;
}

export function validateCommand(raw) {
  const op = raw?.op;
  if (!["fill_bg", "set_color", "set_brush", "stroke", "bezier", "dab"].includes(op)) {
    throw new Error(`Unsupported op: ${op}`);
  }
  const cmd = { op };
  if (op === "fill_bg" || op === "set_color") {
    cmd.color = normalizeHex(raw.color);
    return cmd;
  }
  if (op === "set_brush") {
    if (raw.size != null) cmd.size = Math.max(1, Math.min(200, Number(raw.size)));
    if (raw.opacity != null) cmd.opacity = Math.max(0.05, Math.min(1, Number(raw.opacity)));
    if (raw.style != null) {
      if (!["round", "soft", "flat", "airbrush", "eraser"].includes(raw.style)) {
        throw new Error(`Invalid brush style: ${raw.style}`);
      }
      cmd.style = raw.style;
    }
    if (cmd.size == null && cmd.opacity == null && cmd.style == null) {
      throw new Error("set_brush requires size, opacity, or style");
    }
    return cmd;
  }
  if (op === "stroke" || op === "bezier") {
    const pts = (raw.points || []).map((p) => ({ x: clamp01(p.x), y: clamp01(p.y) }));
    if (pts.length < 2) throw new Error(`${op} requires at least 2 points`);
    cmd.points = pts;
    return cmd;
  }
  if (op === "dab") {
    if (raw.x == null || raw.y == null) throw new Error("dab requires x and y");
    cmd.x = clamp01(raw.x);
    cmd.y = clamp01(raw.y);
    return cmd;
  }
  return cmd;
}

function stripCodeFence(text) {
  const trimmed = text.trim();
  const m = /^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n```$/.exec(trimmed);
  return m ? m[1].trim() : trimmed;
}

function splitArgs(argsStr) {
  const parts = [];
  let cur = "";
  let depth = 0;
  let quote = null;
  for (let i = 0; i < argsStr.length; i++) {
    const ch = argsStr[i];
    if (quote) {
      cur += ch;
      if (ch === quote && argsStr[i - 1] !== "\\") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      cur += ch;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      cur += ch;
    } else if (ch === "," && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function unquoteStr(token) {
  const t = String(token || "").trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseTuplePoint(token) {
  const m = /^\(\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*\)$/.exec(String(token || "").trim());
  if (!m) throw new Error(`Invalid point tuple: ${token}`);
  return { x: clamp01(parseFloat(m[1])), y: clamp01(parseFloat(m[2])) };
}

function parseBrushLine(line) {
  const call = /^([a-zA-Z_][a-zA-Z0-9_]*)\((.*)\)$/.exec(line);
  if (!call) throw new Error(`Invalid .brush syntax: ${line}`);
  const fn = call[1];
  const argTokens = splitArgs(call[2]);

  if (fn === "fill_bg") {
    const val = argTokens[0]?.includes("=") ? argTokens[0].split("=", 2)[1] : argTokens[0];
    return validateCommand({ op: "fill_bg", color: unquoteStr(val) });
  }
  if (fn === "color" || fn === "set_color") {
    const val = argTokens[0]?.includes("=") ? argTokens[0].split("=", 2)[1] : argTokens[0];
    return validateCommand({ op: "set_color", color: unquoteStr(val) });
  }
  if (fn === "brush" || fn === "set_brush") {
    const obj = { op: "set_brush" };
    argTokens.forEach((tok, idx) => {
      if (tok.includes("=")) {
        const [k, v] = tok.split("=", 2).map((s) => s.trim());
        if (k === "size") obj.size = parseFloat(v);
        else if (k === "opacity") obj.opacity = parseFloat(v);
        else if (k === "style") obj.style = unquoteStr(v);
      } else if (idx === 0) obj.size = parseFloat(tok);
      else if (idx === 1) obj.opacity = parseFloat(tok);
      else if (idx === 2) obj.style = unquoteStr(tok);
    });
    return validateCommand(obj);
  }
  if (fn === "stroke" || fn === "bezier") {
    const points = argTokens.map(parseTuplePoint);
    return validateCommand({ op: fn, points });
  }
  if (fn === "dab") {
    const getNum = (tok) => parseFloat(tok.includes("=") ? tok.split("=", 2)[1] : tok);
    return validateCommand({ op: "dab", x: getNum(argTokens[0]), y: getNum(argTokens[1]) });
  }
  throw new Error(`Unknown .brush command: ${fn}`);
}

export function parseBrushScript(text) {
  const cleaned = stripCodeFence(String(text || ""));
  if (!cleaned) return { critique: "", plan: "", commands: [] };
  if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) {
      return { critique: "", plan: "", commands: parsed.map(validateCommand) };
    }
    return {
      critique: String(parsed.critique || ""),
      plan: String(parsed.plan || ""),
      commands: (parsed.commands || []).map(validateCommand),
    };
  }
  const critiques = [];
  const plans = [];
  const commands = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const comment = line.slice(1).trim();
      if (comment.toLowerCase().startsWith("critique:")) critiques.push(comment.slice(9).trim());
      else if (comment.toLowerCase().startsWith("plan:")) plans.push(comment.slice(5).trim());
      continue;
    }
    commands.push(parseBrushLine(line));
  }
  return { critique: critiques.join(" "), plan: plans.join(" "), commands };
}

export function toBrushScript(program, header = "") {
  const lines = [];
  if (header) {
    for (const h of header.split(/\r?\n/)) lines.push(`# ${h}`);
  }
  if (program.critique) lines.push(`# critique: ${program.critique.trim()}`);
  if (program.plan) lines.push(`# plan: ${program.plan.trim()}`);
  if (lines.length) lines.push("");

  for (const cmd of program.commands || []) {
    if (cmd.op === "fill_bg") lines.push(`fill_bg("${cmd.color}")`);
    else if (cmd.op === "set_color") lines.push(`color("${cmd.color}")`);
    else if (cmd.op === "set_brush") {
      const parts = [];
      if (cmd.size != null) {
        parts.push(`size=${Number.isInteger(cmd.size) ? cmd.size : Number(cmd.size).toFixed(1)}`);
      }
      if (cmd.opacity != null) parts.push(`opacity=${Number(cmd.opacity).toFixed(2)}`);
      if (cmd.style != null) parts.push(`style="${cmd.style}"`);
      lines.push(`brush(${parts.join(", ")})`);
    } else if ((cmd.op === "stroke" || cmd.op === "bezier") && cmd.points) {
      const pts = cmd.points.map((p) => `(${p.x.toFixed(3)}, ${p.y.toFixed(3)})`).join(", ");
      lines.push(`${cmd.op}(${pts})`);
    } else if (cmd.op === "dab" && cmd.x != null && cmd.y != null) {
      lines.push(`dab(${cmd.x.toFixed(3)}, ${cmd.y.toFixed(3)})`);
    }
  }
  return lines.join("\n") + (lines.length ? "\n" : "");
}

export const SUNSET_EXAMPLE_BRUSH = `# critique: Initial blank canvas; paint a warm sunset over layered rolling hills and water reflections.
# plan: Fill sky base, blend horizon glow, draw sun disc, layer distant mountains and foreground hills, add water shimmer.

fill_bg("#1B2845")

color("#3D3B6E")
brush(size=160, opacity=0.80, style="soft")
stroke((0.000, 0.240), (0.500, 0.250), (1.000, 0.240))

color("#C85A53")
brush(size=140, opacity=0.82, style="soft")
stroke((0.000, 0.390), (0.500, 0.400), (1.000, 0.390))

color("#F4A261")
brush(size=120, opacity=0.88, style="soft")
stroke((0.000, 0.500), (0.500, 0.510), (1.000, 0.500))

color("#FFE082")
brush(size=96, opacity=0.95, style="soft")
dab(0.520, 0.430)
color("#FFF8D6")
brush(size=60, opacity=1.00, style="round")
dab(0.520, 0.430)

color("#4A3B5C")
brush(size=64, opacity=0.95, style="round")
bezier((0.000, 0.580), (0.280, 0.480), (0.620, 0.570))
bezier((0.520, 0.560), (0.780, 0.460), (1.000, 0.560))
stroke((0.000, 0.610), (0.500, 0.610), (1.000, 0.610))

color("#243B55")
brush(size=140, opacity=0.95, style="flat")
stroke((0.000, 0.720), (0.500, 0.720), (1.000, 0.720))
stroke((0.000, 0.850), (0.500, 0.850), (1.000, 0.850))

color("#F7B267")
brush(size=18, opacity=0.65, style="flat")
stroke((0.460, 0.660), (0.580, 0.660))
stroke((0.440, 0.710), (0.600, 0.710))
stroke((0.480, 0.760), (0.560, 0.760))

color("#17222D")
brush(size=80, opacity=1.00, style="round")
bezier((0.000, 0.720), (0.180, 0.630), (0.400, 0.860))
stroke((0.000, 0.880), (0.220, 0.900), (0.420, 0.960))
bezier((0.640, 0.880), (0.840, 0.650), (1.000, 0.740))
stroke((0.680, 0.920), (0.860, 0.900), (1.000, 0.900))
`;

export const TUTORIAL_SNIPPETS = {
  sky: `# Step 1: Underpainting sky wash
fill_bg("#1D2B53")
color("#C85A53")
brush(size=150, opacity=0.78, style="soft")
stroke((0.000, 0.400), (0.500, 0.420), (1.000, 0.400))
color("#F7B267")
brush(size=120, opacity=0.85, style="soft")
stroke((0.000, 0.560), (0.500, 0.570), (1.000, 0.560))
`,
  sun: `# Step 2: Glowing sun + crisp core
fill_bg("#1D2B53")
color("#C85A53")
brush(size=150, opacity=0.78, style="soft")
stroke((0.000, 0.420), (1.000, 0.420))
color("#FFE082")
brush(size=120, opacity=0.70, style="soft")
dab(0.500, 0.450)
color("#FFF8D6")
brush(size=64, opacity=1.00, style="round")
dab(0.500, 0.450)
`,
  hills: `# Step 3: Bezier ridges & reflections
fill_bg("#2B4263")
color("#F4A261")
brush(size=130, opacity=0.85, style="soft")
stroke((0.000, 0.320), (1.000, 0.320))
color("#2D213B")
brush(size=64, opacity=0.95, style="round")
bezier((0.000, 0.620), (0.300, 0.420), (0.650, 0.600))
bezier((0.450, 0.600), (0.750, 0.440), (1.000, 0.580))
color("#FFE082")
brush(size=16, opacity=0.72, style="flat")
stroke((0.430, 0.720), (0.570, 0.720))
stroke((0.450, 0.780), (0.550, 0.780))
`,
  full: SUNSET_EXAMPLE_BRUSH,
};
