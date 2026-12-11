"use strict";

const { createHash } = require("node:crypto");
const posix = require("node:path").posix;

const mimeTypes = {
  apng: "image/apng", avif: "image/avif", bmp: "image/bmp", gif: "image/gif",
  ico: "image/x-icon", jpeg: "image/jpeg", jpg: "image/jpeg", png: "image/png",
  svg: "image/svg+xml", webp: "image/webp",
};
const encoder = (part) => encodeURIComponent(part).replace(/[!'()*]/g, (character) =>
  "%" + character.charCodeAt(0).toString(16).toUpperCase());
const md5 = (value) => createHash("md5").update(value).digest("hex");

function unescaped(source, index) {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === "\\"; i--) slashes++;
  return slashes % 2 === 0;
}

function collectImages(source, lexer) {
  // Add inert position markers before image syntax. Marked still decides what is
  // an image or inline text, including images inside lists, links, and quotes.
  let prefix = "\uE000xohImage";
  while (source.includes(prefix)) prefix += "x";
  const marker = prefix + "(\\d+)\uE001";
  const markerEnd = new RegExp(marker + "$");
  const markers = () => new RegExp(marker, "g");
  const locations = [];
  const tagged = source.replace(/!\[/g, (match, offset) => {
    if (!unescaped(source, offset)) return match;
    locations.push(offset);
    return prefix + (locations.length - 1) + "\uE001" + match;
  });
  if (!locations.length) return [];

  const found = new Map();
  const visit = (tokens = []) => {
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.type === "image") {
        const mark = tokens[i - 1]?.raw?.match(markerEnd);
        if (!mark) continue;
        const offset = locations[Number(mark[1])];
        const raw = token.raw.replace(markers(), "");
        if (source.slice(offset, offset + raw.length) === raw) {
          found.set(offset, { offset, raw, path: token.href, alt: token.text, title: token.title });
        }
      } else if (token.type === "text" && !token.tokens) {
        for (const match of token.raw.matchAll(markers())) {
          const offset = locations[Number(match[1])];
          const wiki = source.slice(offset).match(/^!\[\[([^|\]\r\n]+)(?:\|([^\]\r\n]*))?\]\]/);
          if (!wiki) continue;
          const imagePath = wiki[1].split("#")[0].trim();
          const extension = posix.extname(imagePath).slice(1).toLowerCase();
          if (!mimeTypes[extension]) continue;
          const alt = wiki[2]?.trim();
          found.set(offset, {
            offset, raw: wiki[0], path: imagePath,
            alt: alt && !/^\d+(?:x\d+)?$/i.test(alt) ? alt : posix.basename(imagePath),
          });
        }
      } else if (!["code", "codespan", "html"].includes(token.type)) {
        visit(token.tokens);
        visit(token.items);
        for (const cell of token.header || []) visit(cell.tokens);
        for (const row of token.rows || []) for (const cell of row) visit(cell.tokens);
      }
    }
  };
  visit(lexer(tagged));
  return [...found.values()].sort((a, b) => a.offset - b.offset);
}

class PostImageError extends Error {
  constructor(message, needsUpyun = false) {
    super(message);
    this.name = "PostImageError";
    this.needsUpyun = needsUpyun;
  }
}

function verifyUpyun(settings) {
  const bucket = settings.upyunBucket?.trim();
  const operator = settings.upyunOperator?.trim();
  const password = settings.upyunPassword;
  let domain;
  try { domain = new URL(settings.upyunDomain?.trim()); } catch { /* missing or invalid URL */ }
  const configured = /^[a-z0-9][a-z0-9-]+$/i.test(bucket || "") && /^[\w.-]+$/.test(operator || "")
    && typeof password === "string" && password.trim() && domain?.protocol === "https:"
    && !domain.username && !domain.password && !domain.search && !domain.hash;
  if (!configured) {
    throw new PostImageError("正文有本地图片。请先在「配置又拍云图床」填好服务名、授权操作员、密码和 HTTPS 图片域名，再发布。", true);
  }
  const folder = (settings.upyunPath?.trim() || "").split("/").filter(Boolean);
  if (folder.some((part) => part === "." || part === ".." || /[\\?#]/.test(part))) {
    throw new PostImageError("又拍云上传目录格式无效，请在图床设置中修改。", true);
  }
  return { bucket, operator, password, domain: domain.href.replace(/\/+$/, ""), folder };
}

async function uploadToUpyun(bytes, extension, settings, request, date = new Date().toUTCString()) {
  const mime = mimeTypes[extension];
  if (!mime) throw new PostImageError("不支持的正文图片格式。");
  const digest = createHash("sha256").update(Buffer.from(bytes)).digest("hex");
  const key = [...settings.folder.map(encoder), "post-" + digest + "." + extension].join("/");
  const path = "/" + settings.bucket + "/" + key;
  const signature = md5(["PUT", path, date, bytes.byteLength, md5(settings.password)].join("&"));
  const response = await request({
    url: "https://v0.api.upyun.com" + path, method: "PUT", body: bytes, contentType: mime,
    headers: {
      Authorization: "UPYUN " + settings.operator + ":" + signature,
      Date: date, "Content-Length": String(bytes.byteLength), "X-Upyun-Mkdir": "true",
    },
    throw: false,
  });
  if (response.status < 200 || response.status >= 300) {
    throw new PostImageError("又拍云上传失败（HTTP " + response.status + "）。");
  }
  return settings.domain + "/" + key;
}

function isRemoteLink(value) {
  return /^(?:https?:\/\/|\/\/|data:image\/)/i.test(value);
}

function markdownLink(image, url) {
  const alt = (image.alt || "").replace(/\\([\[\]\\])/g, "$1").replace(/[[\]\\]/g, "\\$&").replace(/[\r\n]+/g, " ");
  const title = image.title ? " \"" + image.title.replace(/["\\]/g, "\\$&").replace(/[\r\n]+/g, " ") + "\"" : "";
  return "![" + alt + "](<" + url + ">" + title + ")";
}

async function preparePostImages(source, { lexer, findFile, readFile, settings, request, resolveUpload }) {
  if (!source.includes("![")) return source;
  const markdown = source.replace(/\r\n?/g, "\n");
  const local = [];
  for (const image of collectImages(markdown, lexer)) {
    if (isRemoteLink(image.path)) continue;
    const file = findFile(image.path);
    // An existing root-relative Halo attachment is already served by the site.
    if (!file && /^\/upload\//i.test(image.path)) continue;
    if (!file) throw new PostImageError("找不到正文图片「" + image.path + "」。请检查 Obsidian 里的图片链接。");
    const extension = file.extension.toLowerCase();
    if (!mimeTypes[extension]) throw new PostImageError("又拍云上传暂不支持正文图片「" + file.name + "」的格式。");
    local.push({ ...image, file, extension });
  }
  if (!local.length) return source;
  const usesDirectUpyun = [settings.upyunBucket, settings.upyunOperator, settings.upyunPassword, settings.upyunDomain]
    .some((value) => typeof value === "string" && value.trim());
  let upload = usesDirectUpyun ? undefined : await resolveUpload?.();
  if (!upload) {
    const config = verifyUpyun(settings);
    upload = (bytes, extension) => uploadToUpyun(bytes, extension, config, request);
  }
  const urls = new Map();
  for (const image of local) {
    if (urls.has(image.file.path)) continue;
    try {
      const bytes = await readFile(image.file);
      urls.set(image.file.path, await upload(bytes, image.extension, mimeTypes[image.extension]));
    } catch (error) {
      const reason = error instanceof Error && error.message ? error.message : "图床连接或本地读取失败。";
      throw new PostImageError("正文图片「" + image.file.name + "」没有上传成功。" + reason);
    }
  }

  // Replace only the publish payload. The Obsidian file retains its local links.
  let output = markdown;
  for (const image of local.reverse()) {
    output = output.slice(0, image.offset) + markdownLink(image, urls.get(image.file.path))
      + output.slice(image.offset + image.raw.length);
  }
  return output;
}

module.exports = { PostImageError, collectImages, preparePostImages, verifyUpyun, uploadToUpyun };
