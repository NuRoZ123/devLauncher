// Import d'une commande cURL (syntaxe bash ou cmd Windows) en requête, et
// export d'une requête (variables résolues) en commande cURL.
import { HTTP_METHODS, type HttpMethod, type HttpRequestDef, type HttpSendPayload, type KV } from "./types";
import { newRequest, parseQuery } from "./model";

/** Découpe une ligne de commande en arguments (guillemets simples/doubles, échappements). */
function tokenize(cmd: string): string[] {
  // Continuations de ligne : « \ » (bash), « ^ » (cmd), « ` » (PowerShell).
  const src = cmd.replace(/[\\^`]\r?\n/g, " ").replace(/\r?\n/g, " ");
  const out: string[] = [];
  let cur = "";
  let has = false;
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "'") {
      // $'…' (bash ANSI-C) : on garde le contenu, échappements simples.
      const end = src.indexOf("'", i + 1);
      cur += src.slice(i + 1, end < 0 ? undefined : end);
      has = true;
      i = end < 0 ? src.length : end + 1;
    } else if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < src.length && '"\\$`'.includes(src[i + 1])) i++;
        else if (src[i] === "^" && i + 1 < src.length) i++; // échappement cmd
        cur += src[i++];
      }
      i++;
      has = true;
    } else if (c === "\\" && i + 1 < src.length) {
      cur += src[i + 1];
      has = true;
      i += 2;
    } else if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
      i++;
    } else {
      if (c === "$" && src[i + 1] === "'") {
        i++;
        continue;
      }
      cur += c;
      has = true;
      i++;
    }
  }
  if (has) out.push(cur);
  return out;
}

const kv = (key: string, value: string, extra?: Partial<KV>): KV => ({ key, value, enabled: true, ...extra });

/** Convertit une commande cURL en requête ; lève une erreur si ce n'en est pas une. */
export function parseCurl(cmd: string): HttpRequestDef {
  const args = tokenize(cmd.trim());
  if (!args.length || !/^curl(\.exe)?$/i.test(args[0])) throw new Error("La commande doit commencer par « curl ».");
  let method: string | undefined;
  let url = "";
  let user: string | undefined;
  let getMode = false;
  const headers: KV[] = [];
  const data: string[] = [];
  const urlEncoded: string[] = [];
  const multipart: KV[] = [];

  for (let i = 1; i < args.length; i++) {
    let a = args[i];
    let val: string | undefined;
    // --opt=valeur
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    if (eq > 0) {
      val = a.slice(eq + 1);
      a = a.slice(0, eq);
    } else if (/^-[XHdFuAbeo]./.test(a)) {
      // -XPOST, -H'…' : valeur accolée à l'option courte.
      val = a.slice(2);
      a = a.slice(0, 2);
    }
    const next = () => val ?? args[++i] ?? "";
    switch (a) {
      case "-X":
      case "--request":
        method = next().toUpperCase();
        break;
      case "-H":
      case "--header": {
        const h = next();
        const c = h.indexOf(":");
        if (c > 0) headers.push(kv(h.slice(0, c).trim(), h.slice(c + 1).trim()));
        break;
      }
      case "-d":
      case "--data":
      case "--data-raw":
      case "--data-binary":
      case "--data-ascii":
      case "--json":
        data.push(next());
        if (a === "--json" && !headers.some((h) => h.key.toLowerCase() === "content-type"))
          headers.push(kv("Content-Type", "application/json"));
        break;
      case "--data-urlencode":
        urlEncoded.push(next());
        break;
      case "-F":
      case "--form":
      case "--form-string": {
        const f = next();
        const c = f.indexOf("=");
        const name = c >= 0 ? f.slice(0, c) : f;
        const v = c >= 0 ? f.slice(c + 1) : "";
        if (a !== "--form-string" && v.startsWith("@"))
          multipart.push(kv(name, v.slice(1).replace(/;type=.*$/, ""), { file: true }));
        else multipart.push(kv(name, v));
        break;
      }
      case "-u":
      case "--user":
        user = next();
        break;
      case "-G":
      case "--get":
        getMode = true;
        break;
      case "-I":
      case "--head":
        method = "HEAD";
        break;
      case "--url":
        url = next();
        break;
      // Options avec valeur sans effet ici.
      case "-o":
      case "--output":
      case "-m":
      case "--max-time":
      case "--connect-timeout":
      case "-A":
      case "--user-agent":
      case "-e":
      case "--referer":
      case "-b":
      case "--cookie":
      case "-x":
      case "--proxy":
      case "-w":
      case "--write-out":
        if (a === "-A" || a === "--user-agent") headers.push(kv("User-Agent", next()));
        else if (a === "-b" || a === "--cookie") headers.push(kv("Cookie", next()));
        else if (a === "-e" || a === "--referer") headers.push(kv("Referer", next()));
        else next();
        break;
      default:
        if (!a.startsWith("-") && !url) url = a;
    }
  }
  if (!url) throw new Error("Aucune URL trouvée dans la commande.");

  const r = newRequest(url.replace(/^https?:\/\//, "").split("?")[0] || "Requête importée");
  const ct = headers.find((h) => h.key.toLowerCase() === "content-type")?.value.toLowerCase() ?? "";

  if (getMode && (data.length || urlEncoded.length)) {
    const q = [...data, ...urlEncoded].join("&");
    url += (url.includes("?") ? "&" : "?") + q;
  } else if (multipart.length) {
    r.bodyMode = "multipart";
    r.multipart = multipart;
    // La frontière est générée à l'envoi : l'en-tête copié serait faux.
    for (let i = headers.length - 1; i >= 0; i--) if (headers[i].key.toLowerCase() === "content-type") headers.splice(i, 1);
  } else if (data.length || urlEncoded.length) {
    const raw = data.join("&");
    const trimmed = raw.trim();
    if (ct.includes("json") || ((trimmed.startsWith("{") || trimmed.startsWith("[")) && !urlEncoded.length)) {
      r.bodyMode = "json";
      r.bodyRaw = prettyJson(raw);
    } else if ((!ct || ct.includes("x-www-form-urlencoded")) && /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test([raw, ...urlEncoded].filter(Boolean).join("&"))) {
      r.bodyMode = "form";
      const dec = (s: string) => {
        try {
          return decodeURIComponent(s.replace(/\+/g, " "));
        } catch {
          return s;
        }
      };
      const pairs = [
        ...raw.split("&").filter(Boolean).map((p) => [p, true] as const),
        ...urlEncoded.map((p) => [p, false] as const),
      ];
      r.form = pairs.map(([p, encoded]) => {
        const c = p.indexOf("=");
        const k = c >= 0 ? p.slice(0, c) : p;
        const v = c >= 0 ? p.slice(c + 1) : "";
        return kv(encoded ? dec(k) : k, encoded ? dec(v) : v);
      });
      for (let i = headers.length - 1; i >= 0; i--) if (headers[i].key.toLowerCase() === "content-type") headers.splice(i, 1);
    } else {
      r.bodyMode = "text";
      r.bodyRaw = raw;
    }
  }

  const m = (method ?? (r.bodyMode !== "none" ? "POST" : "GET")) as HttpMethod;
  r.method = HTTP_METHODS.includes(m) ? m : "GET";
  r.url = url;
  r.params = parseQuery(url);
  r.headers = headers.filter((h) => h.key.toLowerCase() !== "authorization" || !/^(bearer|basic)\s/i.test(h.value));

  // En-tête Authorization connu → onglet Auth.
  const authH = headers.find((h) => h.key.toLowerCase() === "authorization")?.value ?? "";
  const bearer = /^bearer\s+(.+)$/i.exec(authH);
  const basic = /^basic\s+(.+)$/i.exec(authH);
  if (user != null) {
    const c = user.indexOf(":");
    r.auth = { type: "basic", username: c >= 0 ? user.slice(0, c) : user, password: c >= 0 ? user.slice(c + 1) : "" };
  } else if (bearer) r.auth = { type: "bearer", token: bearer[1].trim() };
  else if (basic) {
    try {
      const dec = atob(basic[1].trim());
      const c = dec.indexOf(":");
      r.auth = { type: "basic", username: dec.slice(0, Math.max(c, 0)), password: dec.slice(c + 1) };
    } catch {
      r.headers.push(kv("Authorization", authH));
    }
  } else r.auth = { type: "none" };
  return r;
}

export function prettyJson(s: string): string {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s;
  }
}

/** Guillemets simples bash : ' → '\'' */
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Commande cURL (bash) équivalente à une charge utile prête à envoyer. */
export function toCurl(p: HttpSendPayload): string {
  const parts = ["curl"];
  if (p.method === "HEAD") parts.push("-I");
  else if (p.method !== "GET" || p.body.kind !== "none") parts.push("-X", p.method);
  parts.push(q(p.url));
  const lines = [parts.join(" ")];
  for (const [k, v] of p.headers) lines.push(`-H ${q(`${k}: ${v}`)}`);
  switch (p.body.kind) {
    case "raw":
      lines.push(`--data-raw ${q(p.body.content)}`);
      break;
    case "form":
      for (const [k, v] of p.body.fields) lines.push(`--data-urlencode ${q(`${k}=${v}`)}`);
      break;
    case "multipart":
      for (const f of p.body.parts) lines.push(`-F ${q(`${f.name}=${f.file ? "@" + f.value.replace(/\\/g, "/") : f.value}`)}`);
      break;
  }
  return lines.join(" \\\n  ");
}
