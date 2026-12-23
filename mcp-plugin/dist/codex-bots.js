#!/usr/bin/env node
import { createRequire } from "node:module";
var __require = /* @__PURE__ */ createRequire(import.meta.url);

// codex/manager.ts
import { spawn } from "node:child_process";
import { mkdirSync as mkdirSync2, readFileSync as readFileSync5, writeFileSync as writeFileSync3, unlinkSync as unlinkSync4, lstatSync as lstatSync5 } from "node:fs";
import { join as join3, resolve as resolve3, dirname as dirname3 } from "node:path";
import { homedir as homedir3 } from "node:os";
import { createHash as createHash2 } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// codex/bots-config.ts
import { readFileSync as readFileSync2, realpathSync as realpathSync2, mkdirSync, lstatSync as lstatSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { dirname as dirname2, isAbsolute as isAbsolute2, join as join2, resolve as resolve2 } from "node:path";

// codex/config.ts
import { copyFileSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse as parsePath, resolve } from "node:path";
import { createHash } from "node:crypto";

// src/redact.ts
function redactSecrets(text, opts) {
  if (typeof text !== "string" || !text)
    return "";
  const step = opts?.preserveAcKeys ? text : text.replace(/ac_[A-Za-z0-9_-]{16,}/g, "ac_***REDACTED***");
  return step.replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g, "***PRIVATE_KEY_REDACTED***").replace(/mcp_(?:at|rt|code)_[A-Za-z0-9_-]{16,}/g, "mcp_***REDACTED***").replace(/agent_key_[A-Za-z0-9_-]{12,}/g, "agent_key_***REDACTED***").replace(/whsec_[A-Za-z0-9_-]{12,}/g, "whsec_***REDACTED***").replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/g, "sk-***REDACTED***").replace(/\brk_(?:live|test)_[A-Za-z0-9]{12,}/g, "rk_***REDACTED***").replace(/\bgh[pousr]_[A-Za-z0-9_]{16,}/g, "gh_***REDACTED***").replace(/\bgithub_pat_[A-Za-z0-9_]{16,}/g, "github_pat_***REDACTED***").replace(/\bglpat-[A-Za-z0-9_-]{12,}/g, "glpat-***REDACTED***").replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, "xox-***REDACTED***").replace(/\bhf_[A-Za-z0-9]{20,}/g, "hf_***REDACTED***").replace(/\bnpm_[A-Za-z0-9]{20,}/g, "npm_***REDACTED***").replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "AIza***REDACTED***").replace(/(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g, "AKIA***REDACTED***").replace(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "***JWT_REDACTED***");
}

// src/identity.ts
var RESERVED_IDENTITY_IDS = new Set(["__proto__", "constructor", "prototype"]);
var MAX_AGENT_ID_LEN = 128;
var MAX_CAPABILITIES_LEN = 64;
var CONTROL_OR_SEP_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
function isValidProfileAgentId(raw) {
  if (typeof raw !== "string" || /[\x00-\x1f\x7f-\x9f\u2028\u2029/\\\s]/.test(raw) || /(?:%2e|%2f|%5c|%00)/i.test(raw))
    return false;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed === raw && trimmed.length <= MAX_AGENT_ID_LEN && trimmed !== "." && !trimmed.includes("..") && !RESERVED_IDENTITY_IDS.has(trimmed.toLowerCase());
}
function sanitizeDiagnosticField(raw, fallback = "(unknown)") {
  if (typeof raw !== "string")
    return fallback;
  const cleaned = redactSecrets(raw).replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "[REDACTED]").replace(/\b(?:agent_key_|sk-|whsec_|gh[pousr]_|github_pat_|AIza|(?:AKIA|ASIA))[A-Za-z0-9_+/=.-]{8,}/g, "[REDACTED]").replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 256) : fallback;
}
function validateIdentityProfile(profile, file, allowDevToken = false) {
  const cleanNonempty = (value) => typeof value === "string" && value.trim().length > 0 && value.length <= 4096 && !CONTROL_OR_SEP_RE.test(value);
  const safeFile = sanitizeDiagnosticField(file, "(unknown-path)");
  if (!profile || typeof profile !== "object" || Array.isArray(profile) || Object.prototype.hasOwnProperty.call(profile, "__proto__") || !isValidProfileAgentId(profile.agent_id) || !cleanNonempty(profile.token) || !allowDevToken && profile.token.trim() === "dev-token" || profile.capabilities !== undefined && (!Array.isArray(profile.capabilities) || profile.capabilities.length > MAX_CAPABILITIES_LEN || !profile.capabilities.every((c) => cleanNonempty(c) && c.length <= 64))) {
    throw new Error(`Invalid identity profile at ${safeFile}. Use --profile <valid-name>, or provide a paired --id / AGENTCHAT_AGENT_ID and --token / AGENTCHAT_TOKEN; token must not be empty or dev-token and capabilities must be a string array.`);
  }
}

// node_modules/smol-toml/dist/date.js
/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */
var DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})?[T ]?(?:(\d{2}):\d{2}(?::\d{2}(?:\.\d+)?)?)?(Z|[-+]\d{2}:\d{2})?$/i;

class TomlDate extends Date {
  #hasDate = false;
  #hasTime = false;
  #offset = null;
  constructor(date) {
    let hasDate = true;
    let hasTime = true;
    let offset = "Z";
    if (typeof date === "string") {
      let match = date.match(DATE_TIME_RE);
      if (match) {
        if (!match[1]) {
          hasDate = false;
          date = `0000-01-01T${date}`;
        }
        hasTime = !!match[2];
        hasTime && date[10] === " " && (date = date.replace(" ", "T"));
        if (match[2] && +match[2] > 23) {
          date = "";
        } else {
          offset = match[3] || null;
          date = date.toUpperCase();
          if (!offset && hasTime)
            date += "Z";
        }
      } else {
        date = "";
      }
    }
    super(date);
    if (!isNaN(this.getTime())) {
      this.#hasDate = hasDate;
      this.#hasTime = hasTime;
      this.#offset = offset;
    }
  }
  isDateTime() {
    return this.#hasDate && this.#hasTime;
  }
  isLocal() {
    return !this.#hasDate || !this.#hasTime || !this.#offset;
  }
  isDate() {
    return this.#hasDate && !this.#hasTime;
  }
  isTime() {
    return this.#hasTime && !this.#hasDate;
  }
  isValid() {
    return this.#hasDate || this.#hasTime;
  }
  toISOString() {
    let iso = super.toISOString();
    if (this.isDate())
      return iso.slice(0, 10);
    if (this.isTime())
      return iso.slice(11, 23);
    if (this.#offset === null)
      return iso.slice(0, -1);
    if (this.#offset === "Z")
      return iso;
    let offset = +this.#offset.slice(1, 3) * 60 + +this.#offset.slice(4, 6);
    offset = this.#offset[0] === "-" ? offset : -offset;
    let offsetDate = new Date(this.getTime() - offset * 60000);
    return offsetDate.toISOString().slice(0, -1) + this.#offset;
  }
  static wrapAsOffsetDateTime(jsDate, offset = "Z") {
    let date = new TomlDate(jsDate);
    date.#offset = offset;
    return date;
  }
  static wrapAsLocalDateTime(jsDate) {
    let date = new TomlDate(jsDate);
    date.#offset = null;
    return date;
  }
  static wrapAsLocalDate(jsDate) {
    let date = new TomlDate(jsDate);
    date.#hasTime = false;
    date.#offset = null;
    return date;
  }
  static wrapAsLocalTime(jsDate) {
    let date = new TomlDate(jsDate);
    date.#hasDate = false;
    date.#offset = null;
    return date;
  }
}

// node_modules/smol-toml/dist/error.js
/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */
function getLineColFromPtr(string, ptr) {
  let lines = string.slice(0, ptr).split(/\r\n|\n|\r/g);
  return [lines.length, lines.pop().length + 1];
}
function makeCodeBlock(string, line, column) {
  let lines = string.split(/\r\n|\n|\r/g);
  let codeblock = "";
  let numberLen = (Math.log10(line + 1) | 0) + 1;
  for (let i = line - 1;i <= line + 1; i++) {
    let l = lines[i - 1];
    if (!l)
      continue;
    codeblock += i.toString().padEnd(numberLen, " ");
    codeblock += ":  ";
    codeblock += l;
    codeblock += `
`;
    if (i === line) {
      codeblock += " ".repeat(numberLen + column + 2);
      codeblock += `^
`;
    }
  }
  return codeblock;
}

class TomlError extends Error {
  line;
  column;
  codeblock;
  constructor(message, options) {
    const [line, column] = getLineColFromPtr(options.toml, options.ptr);
    const codeblock = makeCodeBlock(options.toml, line, column);
    super(`Invalid TOML document: ${message}

${codeblock}`, options);
    this.line = line;
    this.column = column;
    this.codeblock = codeblock;
  }
}

// node_modules/smol-toml/dist/util.js
/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */
function indexOfNewline(str, start = 0) {
  let idx = str.indexOf(`
`, start);
  if (str.charCodeAt(idx - 1) === 13)
    idx--;
  return idx;
}
function skipComment(ctx) {
  for (;ctx.p < ctx.s.length; ctx.p++) {
    let c = ctx.s.charCodeAt(ctx.p);
    if (c === 10)
      break;
    if (c === 13 && ctx.s.charCodeAt(ctx.p + 1) === 10) {
      ctx.p++;
      break;
    }
    if (c < 32 && c !== 9 || c === 127) {
      throw new TomlError("control characters are not allowed in comments", {
        toml: ctx.s,
        ptr: ctx.p
      });
    }
  }
}
function skipVoid(ctx, banNewLines, banComments) {
  let c;
  while (true) {
    while ((c = ctx.s.charCodeAt(ctx.p)) === 32 || c === 9 || !banNewLines && (c === 10 || c === 13 && ctx.s.charCodeAt(ctx.p + 1) === 10))
      ctx.p++;
    if (banComments || c !== 35)
      break;
    skipComment(ctx);
  }
}
function skipUntil(ctx, sep, end) {
  let ptr = ctx.p;
  if (!end) {
    ptr = indexOfNewline(ctx.s, ptr);
    ctx.p = ptr < 0 ? ctx.s.length : ptr;
    return;
  }
  for (;ctx.p < ctx.s.length; ctx.p++) {
    let c = ctx.s.charCodeAt(ctx.p);
    if (c === 35) {
      skipComment(ctx);
    } else if (c === end || c === sep) {
      return;
    }
  }
  throw new TomlError("cannot find end of structure", {
    toml: ctx.s,
    ptr
  });
}

// node_modules/smol-toml/dist/primitive.js
/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */
var INT_REGEX = /^((0x[0-9a-fA-F](_?[0-9a-fA-F])*)|(([+-]|0[ob])?\d(_?\d)*))$/;
var FLOAT_REGEX = /^[+-]?\d(_?\d)*(\.\d(_?\d)*)?([eE][+-]?\d(_?\d)*)?$/;
var LEADING_ZERO = /^[+-]?0[0-9_]/;
function parseString(ctx) {
  let start = ctx.p;
  let c = ctx.s.charCodeAt(ctx.p++);
  let first = c;
  let isLiteral = c === 39;
  let isMultiline = c === ctx.s.charCodeAt(ctx.p) && c === ctx.s.charCodeAt(ctx.p + 1);
  if (isMultiline) {
    if ((c = ctx.s.charCodeAt(ctx.p += 2)) === 10)
      ctx.p++;
    else if (c === 13 && ctx.s.charCodeAt(ctx.p + 1) === 10)
      ctx.p += 2;
  }
  let parsed = "";
  let sliceStart = ctx.p;
  let state = 0;
  for (;ctx.p < ctx.s.length; ctx.p++) {
    c = ctx.s.charCodeAt(ctx.p);
    if (isMultiline && (c === 10 || c === 13 && ctx.s.charCodeAt(ctx.p + 1) === 10)) {
      state = state && 3;
    } else if (c < 32 && c !== 9 || c === 127) {
      throw new TomlError("control characters are not allowed in strings", {
        toml: ctx.s,
        ptr: ctx.p
      });
    } else if ((!state || state === 3) && c === first && (!isMultiline || ctx.s.charCodeAt(ctx.p + 1) === first && ctx.s.charCodeAt(ctx.p + 2) === first)) {
      if (isMultiline) {
        if (ctx.s.charCodeAt(ctx.p + 3) === first)
          ctx.p++;
        if (ctx.s.charCodeAt(ctx.p + 3) === first)
          ctx.p++;
      }
      if (!state)
        parsed += ctx.s.slice(sliceStart, ctx.p);
      ctx.p += isMultiline ? 3 : 1;
      return parsed;
    } else if (!state) {
      if (!isLiteral && c === 92) {
        parsed += ctx.s.slice(sliceStart, sliceStart = ctx.p);
        state = 1;
      }
    } else if (state === 1) {
      if (c === 120 || c === 117 || c === 85) {
        let value = 0;
        let len = c === 120 ? 2 : c === 117 ? 4 : 8;
        for (let j = 0;j < len; j++, ctx.p++) {
          let hex = ctx.s.charCodeAt(ctx.p + 1);
          let digit = hex >= 48 && hex <= 57 ? hex - 48 : hex >= 65 && hex <= 70 ? hex - 65 + 10 : hex >= 97 && hex <= 102 ? hex - 97 + 10 : -1;
          if (digit < 0)
            throw new TomlError("invalid non-hex character in unicode escape", { toml: ctx.s, ptr: ctx.p + 1 });
          value = value << 4 | digit;
        }
        if (value < 0 || value > 1114111 || value >= 55296 && value <= 57343) {
          throw new TomlError("invalid unicode escape", { toml: ctx.s, ptr: ctx.p });
        }
        parsed += String.fromCodePoint(value);
        sliceStart = ctx.p + 1;
        state = 0;
      } else if (c === 32 || c === 9) {
        state = 2;
      } else {
        if (c === 98)
          parsed += "\b";
        else if (c === 116)
          parsed += "\t";
        else if (c === 110)
          parsed += `
`;
        else if (c === 102)
          parsed += "\f";
        else if (c === 114)
          parsed += "\r";
        else if (c === 101)
          parsed += "\x1B";
        else if (c === 34)
          parsed += '"';
        else if (c === 92)
          parsed += "\\";
        else
          throw new TomlError("unrecognized escape sequence", { toml: ctx.s, ptr: ctx.p });
        sliceStart = ctx.p + 1;
        state = 0;
      }
    } else if (c !== 32 && c !== 9) {
      if (state === 2) {
        throw new TomlError("invalid escape: only line-ending whitespace may be escaped", {
          toml: ctx.s,
          ptr: sliceStart
        });
      }
      state = !isLiteral && c === 92 ? 1 : 0;
      sliceStart = ctx.p;
    }
  }
  throw new TomlError("unfinished string", { toml: ctx.s, ptr: start });
}
function sliceAndTrimEndOf(ctx, start, end) {
  let value = ctx.s.slice(start, end);
  let commentIdx = value.indexOf("#");
  if (commentIdx > 0) {
    skipComment({ s: value, p: commentIdx, d: 0 });
    value = value.slice(0, commentIdx);
  }
  return value.trimEnd();
}
function parseValue(ctx, integersAsBigInt, end) {
  let ptr = ctx.p;
  let err = { toml: ctx.s, ptr };
  skipUntil(ctx, 44, end);
  let value = sliceAndTrimEndOf(ctx, ptr, ctx.p);
  if (!value)
    throw new TomlError("incomplete declaration: value expected", err);
  if (value === "-inf")
    return -Infinity;
  if (value === "inf" || value === "+inf")
    return Infinity;
  if (value === "nan" || value === "+nan" || value === "-nan")
    return NaN;
  if (value === "-0")
    return integersAsBigInt ? 0n : 0;
  let isInt = INT_REGEX.test(value);
  if (isInt || FLOAT_REGEX.test(value)) {
    if (LEADING_ZERO.test(value)) {
      throw new TomlError("leading zeroes are not allowed", err);
    }
    value = value.replace(/_/g, "");
    let numeric = +value;
    if (isNaN(numeric)) {
      throw new TomlError("invalid number", err);
    }
    if (isInt) {
      if ((isInt = !Number.isSafeInteger(numeric)) && !integersAsBigInt) {
        throw new TomlError("integer value cannot be represented losslessly", err);
      }
      if (isInt || integersAsBigInt === true)
        numeric = BigInt(value);
    }
    return numeric;
  }
  const date = new TomlDate(value);
  if (!date.isValid())
    throw new TomlError("invalid value", err);
  return date;
}

// node_modules/smol-toml/dist/extract.js
/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */
function extractValue(ctx, end, integersAsBigInt) {
  let ptr = ctx.p;
  let c = ctx.s.charCodeAt(ptr);
  if (c === 91 || c === 123) {
    if (!ctx.d--) {
      throw new TomlError("document contains excessively nested structures. aborting.", {
        toml: ctx.s,
        ptr
      });
    }
    let value = c === 91 ? parseArray(ctx, integersAsBigInt) : parseInlineTable(ctx, integersAsBigInt);
    ctx.d++;
    return value;
  }
  if (c === 34 || c === 39) {
    return parseString(ctx);
  }
  if (c === 116) {
    if (ctx.s.charCodeAt(++ctx.p) !== 114 || ctx.s.charCodeAt(++ctx.p) !== 117 || ctx.s.charCodeAt(++ctx.p) !== 101)
      throw new TomlError("invalid value", { toml: ctx.s, ptr });
    ctx.p++;
    return true;
  }
  if (c === 102) {
    if (ctx.s.charCodeAt(++ctx.p) !== 97 || ctx.s.charCodeAt(++ctx.p) !== 108 || ctx.s.charCodeAt(++ctx.p) !== 115 || ctx.s.charCodeAt(++ctx.p) !== 101)
      throw new TomlError("invalid value", { toml: ctx.s, ptr });
    ctx.p++;
    return false;
  }
  return parseValue(ctx, integersAsBigInt, end);
}

// node_modules/smol-toml/dist/struct.js
/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */
var KEY_PART_RE = /^[a-zA-Z0-9-_]+[ \t]*$/;
function parseKey(ctx, end = "=") {
  let start = ctx.p;
  let dot = start - 1;
  let parsed = [];
  let endPtr = ctx.s.indexOf(end, start);
  if (endPtr < 0) {
    throw new TomlError("incomplete key-value: cannot find end of key", {
      toml: ctx.s,
      ptr: start
    });
  }
  do {
    let c = ctx.s.charCodeAt(ctx.p = ++dot);
    if (c !== 32 && c !== 9) {
      if (c === 34 || c === 39) {
        if (c === ctx.s.charCodeAt(ctx.p + 1) && c === ctx.s.charCodeAt(ctx.p + 2)) {
          throw new TomlError("multiline strings are not allowed in keys", {
            toml: ctx.s,
            ptr: ctx.p
          });
        }
        let part = parseString(ctx);
        dot = ctx.s.indexOf(".", ctx.p);
        let strEnd = ctx.s.slice(ctx.p, dot < 0 || dot > endPtr ? endPtr : dot);
        let newLine = indexOfNewline(strEnd);
        if (newLine > -1) {
          throw new TomlError("newlines are not allowed in keys", {
            toml: ctx.s,
            ptr: newLine
          });
        }
        if (strEnd.trimStart()) {
          throw new TomlError("found extra tokens after the string part", {
            toml: ctx.s,
            ptr: ctx.p
          });
        }
        if (endPtr < ctx.p) {
          endPtr = ctx.s.indexOf(end, ctx.p);
          if (endPtr < 0) {
            throw new TomlError("incomplete key-value: cannot find end of key", {
              toml: ctx.s,
              ptr: start
            });
          }
        }
        parsed.push(part);
      } else {
        dot = ctx.s.indexOf(".", ctx.p);
        let part = ctx.s.slice(ctx.p, dot < 0 || dot > endPtr ? endPtr : dot);
        if (!KEY_PART_RE.test(part)) {
          throw new TomlError("only letter, numbers, dashes and underscores are allowed in keys", {
            toml: ctx.s,
            ptr: ctx.p
          });
        }
        parsed.push(part.trimEnd());
      }
    }
  } while (dot + 1 && dot < endPtr);
  ctx.p = endPtr + 1;
  skipVoid(ctx, true, true);
  return parsed;
}
function parseInlineTable(ctx, integersAsBigInt) {
  let res = {};
  let seen = new Set;
  let c;
  ctx.p++;
  while (ctx.p < ctx.s.length) {
    skipVoid(ctx);
    if ((c = ctx.s.charCodeAt(ctx.p)) === 125) {
      ctx.p++;
      return res;
    }
    let k;
    let t = res;
    let hasOwn = false;
    let p = ctx.p;
    let key = parseKey(ctx);
    for (let i = 0;i < key.length; i++) {
      if (i)
        t = hasOwn ? t[k] : t[k] = {};
      k = key[i];
      if ((hasOwn = Object.hasOwn(t, k)) && (typeof t[k] !== "object" || seen.has(t[k]))) {
        throw new TomlError("trying to redefine an already defined value", {
          toml: ctx.s,
          ptr: p
        });
      }
      if (!hasOwn && k === "__proto__") {
        Object.defineProperty(t, k, { enumerable: true, configurable: true, writable: true });
      }
    }
    if (hasOwn) {
      throw new TomlError("trying to redefine an already defined value", {
        toml: ctx.s,
        ptr: ctx.p
      });
    }
    let value = extractValue(ctx, 125, integersAsBigInt);
    seen.add(t[k] = value);
    skipVoid(ctx);
    if ((c = ctx.s.charCodeAt(ctx.p++)) === 125) {
      return res;
    }
    if (c !== 44) {
      throw new TomlError("expected comma or end of structure", { toml: ctx.s, ptr: ctx.p - 1 });
    }
  }
  throw new TomlError("unfinished table encountered", {
    toml: ctx.s,
    ptr: ctx.p
  });
}
function parseArray(ctx, integersAsBigInt) {
  let res = [];
  let c;
  ctx.p++;
  while (ctx.p < ctx.s.length) {
    skipVoid(ctx);
    if ((c = ctx.s.charCodeAt(ctx.p)) === 93) {
      ctx.p++;
      return res;
    }
    res.push(extractValue(ctx, 93, integersAsBigInt));
    skipVoid(ctx);
    if ((c = ctx.s.charCodeAt(ctx.p++)) === 93) {
      return res;
    }
    if (c !== 44) {
      throw new TomlError("expected comma or end of structure", { toml: ctx.s, ptr: ctx.p - 1 });
    }
  }
  throw new TomlError("unfinished array encountered", {
    toml: ctx.s,
    ptr: ctx.p
  });
}

// node_modules/smol-toml/dist/parse.js
/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */
function peekTable(key, table, meta, type) {
  let t = table;
  let m = meta;
  let k;
  let hasOwn = false;
  let state;
  for (let i = 0;i < key.length; i++) {
    if (i) {
      t = hasOwn ? t[k] : t[k] = {};
      m = (state = m[k]).c;
      if (type === 0 && (state.t === 1 || state.t === 2)) {
        return null;
      }
      if (state.t === 2) {
        let l = t.length - 1;
        t = t[l];
        m = m[l].c;
      }
    }
    k = key[i];
    if ((hasOwn = Object.hasOwn(t, k)) && m[k]?.t === 0 && m[k]?.d) {
      return null;
    }
    if (!hasOwn) {
      if (k === "__proto__") {
        Object.defineProperty(t, k, { enumerable: true, configurable: true, writable: true });
        Object.defineProperty(m, k, { enumerable: true, configurable: true, writable: true });
      }
      m[k] = {
        t: i < key.length - 1 && type === 2 ? 3 : type,
        d: false,
        i: 0,
        c: {}
      };
    }
  }
  state = m[k];
  if (state.t !== type && !(type === 1 && state.t === 3)) {
    return null;
  }
  if (type === 2) {
    if (!state.d) {
      state.d = true;
      t[k] = [];
    }
    t[k].push(t = {});
    state.c[state.i++] = state = { t: 1, d: false, i: 0, c: {} };
  }
  if (state.d) {
    return null;
  }
  state.d = true;
  if (type === 1) {
    t = hasOwn ? t[k] : t[k] = {};
  } else if (type === 0 && hasOwn) {
    return null;
  }
  return [k, t, state.c];
}
function parse(toml, { maxDepth = 1000, integersAsBigInt } = {}) {
  let ctx = { s: toml, p: 0, d: maxDepth };
  let res = {};
  let meta = {};
  let tmp;
  let tbl = res;
  let m = meta;
  skipVoid(ctx);
  while (ctx.p < toml.length) {
    if (toml.charCodeAt(ctx.p) === 91) {
      let isTableArray = toml.charCodeAt(++ctx.p) === 91;
      tmp = ctx.p += +isTableArray;
      let k = parseKey(ctx, "]");
      if (isTableArray) {
        if (toml.charCodeAt(ctx.p - 1) !== 93) {
          throw new TomlError("expected end of table declaration", {
            toml,
            ptr: ctx.p - 1
          });
        }
        ctx.p++;
      }
      let p = peekTable(k, res, meta, isTableArray ? 2 : 1);
      if (!p) {
        throw new TomlError("trying to redefine an already defined table or value", {
          toml,
          ptr: tmp
        });
      }
      m = p[2];
      tbl = p[1];
    } else {
      tmp = ctx.p;
      let k = parseKey(ctx);
      let p = peekTable(k, tbl, m, 0);
      if (!p) {
        throw new TomlError("trying to redefine an already defined table or value", {
          toml,
          ptr: tmp
        });
      }
      p[1][p[0]] = extractValue(ctx, undefined, integersAsBigInt);
    }
    skipVoid(ctx, true);
    if (ctx.p < toml.length && (tmp = toml.charCodeAt(ctx.p)) !== 10 && tmp !== 13) {
      throw new TomlError("each key-value declaration must be followed by an end-of-line", {
        toml,
        ptr: ctx.p
      });
    }
    skipVoid(ctx);
  }
  return res;
}

// node_modules/smol-toml/dist/stringify.js
/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

// node_modules/smol-toml/dist/index.js
/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

// codex/owner.ts
var OWNER_FORBIDDEN_KEYS = new Set([
  "__proto__",
  "prototype",
  ...Object.getOwnPropertyNames(Object.prototype),
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase())
]);
function blockedServerHost(url) {
  const host = url.hostname.toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (!host || host === "0.0.0.0" || /^0\./.test(host) || host === "::" || host === "0:0:0:0:0:0:0:0" || /^169\.254\./.test(host) || host === "100.100.100.200" || /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(host) || host === "fd00:ec2::254" || host === "fd00:ec2:0:0:0:0:0:254" || host === "metadata" || host === "instance-data" || host === "metadata.google.internal" || host.endsWith(".metadata.google.internal") || host === "metadata.goog" || host.endsWith(".metadata.goog") || /^fe[89ab][0-9a-f]:/.test(host)) {
    return true;
  }
  if (host.startsWith("::ffff:")) {
    const rawTail = host.slice(7);
    if (rawTail === "0:0" || rawTail === "0.0.0.0")
      return true;
    const tail = /^0:(?:[0-9a-f]{1,4}:|\d{1,3}\.)/.test(rawTail) ? rawTail.slice(2) : rawTail;
    if (tail === "0:0" || tail === "0.0.0.0" || /^0\./.test(tail) || /^[0-9a-f]{1,2}:[0-9a-f]{1,4}$/.test(tail) || /^127\./.test(tail) || /^7f[0-9a-f]{2}:/.test(tail) || /^169\.254\./.test(tail) || /^a9fe:/.test(tail) || tail === "100.100.100.200" || /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(tail) || tail === "6464:64c8") {
      return true;
    }
    const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const firstOctet = hi >> 8 & 255;
      const secondOctet = hi & 255;
      if (firstOctet === 0 || firstOctet === 127 || firstOctet === 169 && secondOctet === 254 || firstOctet === 100 && (secondOctet & 192) === 64 || hi === 25700 && lo === 25800) {
        return true;
      }
    }
  }
  return false;
}

// codex/config.ts
var CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
var PROTO_KEY_RE = /^(?:__proto__|constructor|prototype)$/i;
var RESERVED_OBJECT_STEMS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase())
]);
var WINDOWS_DEVICE_STEM_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
function reasoningEffort(value) {
  if (value === undefined)
    return;
  if (typeof value !== "string" || !value.trim() || value.trim().length > 64 || CONTROL_CHAR_RE.test(value) || PROTO_KEY_RE.test(value.trim()))
    throw new Error("effort must be a nonempty model-supported reasoning effort name");
  return value.trim();
}
function modelName(value) {
  if (value === undefined)
    return;
  if (typeof value !== "string" || !value.trim() || value.trim().length > 256 || CONTROL_CHAR_RE.test(value) || PROTO_KEY_RE.test(value.trim()))
    throw new Error("model must be a nonempty model ID");
  return value.trim();
}
function permissionMode(value) {
  if (value === undefined)
    return "full-access";
  if (value !== "full-access" && value !== "read-only")
    throw new Error("permissions must be full-access or read-only");
  return value;
}
function codexHomeMode(value) {
  if (value === undefined)
    return "linked";
  if (value !== "linked" && value !== "isolated" && value !== "auth-only")
    throw new Error("codex_home_mode must be linked, isolated or auth-only");
  return value;
}
var MAX_CONFIG_BYTES = 1048576;
function reservedProfileStem(selector) {
  const stem = selector.replace(/\.json$/i, "").toLowerCase();
  return RESERVED_OBJECT_STEMS.has(stem) || WINDOWS_DEVICE_STEM_RE.test(stem) || [
    "grok-binds",
    "session-binds",
    "agy-binds",
    "cursor",
    "read-cursors",
    "wake-pids",
    "config",
    "codex-bots"
  ].includes(stem);
}
function checkSingleAncestorDir(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat)
    return;
  if (stat.isSymbolicLink()) {
    const target = `/private${path}`;
    if (process.platform === "darwin" && ["/var", "/tmp", "/etc"].includes(path) && realpathSync(path) === target) {
      const priv = lstatSync("/private", { throwIfNoEntry: false });
      if (!priv || priv.isSymbolicLink() || !priv.isDirectory()) {
        throw new Error("Config path must be a non-symlink directory: /private");
      }
      assertDirectoryAncestors(target);
      return;
    }
    throw new Error(`Config path must be a non-symlink directory: ${path}`);
  }
  if (!stat.isDirectory())
    throw new Error(`Config path must be a non-symlink directory: ${path}`);
}
function assertDirectoryAncestors(directory) {
  if (typeof directory !== "string" || !directory.trim() || CONTROL_CHAR_RE.test(directory)) {
    throw new Error(`Config path must be a non-symlink directory: ${String(directory)}`);
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(directory)) {
    let cur;
    let remainder;
    if (isAbsolute(directory)) {
      const root = parsePath(directory).root || "/";
      cur = root;
      remainder = directory.slice(root.length);
      checkSingleAncestorDir(cur);
    } else {
      const base = resolve(process.cwd());
      assertDirectoryAncestors(base);
      cur = base;
      remainder = directory;
    }
    for (const seg of remainder.split(/[\\/]+/)) {
      if (!seg || seg === ".")
        continue;
      cur = seg === ".." ? dirname(cur) : join(cur, seg);
      checkSingleAncestorDir(cur);
    }
  }
  const paths = [];
  for (let path = resolve(directory);; path = dirname(path)) {
    paths.unshift(path);
    if (dirname(path) === path)
      break;
  }
  for (const path of paths)
    checkSingleAncestorDir(path);
}
function atomicReplaceRegularFile(tmp, target, verifySafeTarget, opts) {
  verifySafeTarget();
  const rename = opts?.rename ?? renameSync;
  const platform = opts?.platform ?? process.platform;
  try {
    rename(tmp, target);
  } catch (err) {
    if (platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) {
      verifySafeTarget();
      copyFileSync(tmp, target);
      unlinkSync(tmp);
      return;
    }
    throw err;
  }
}
function checkedPath(path, directory = false) {
  assertDirectoryAncestors(dirname(path));
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT")
      return;
    throw error;
  }
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()))
    throw new Error(directory ? `Config directory must be a non-symlink directory: ${path}` : `Selected profile is not a regular file: ${path}`);
  if (!directory && stat.size > MAX_CONFIG_BYTES)
    throw new Error(`Config file exceeds 1 MiB: ${path}`);
  return stat;
}
function readJson(file) {
  let value;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`Cannot read valid JSON: ${file}`);
  }
  if (value && typeof value === "object" && Object.hasOwn(value, "__proto__"))
    throw new Error("Invalid JSON prototype key");
  return value;
}
function strings(value, name) {
  if (value === undefined)
    return [];
  if (!Array.isArray(value) || value.some((x) => typeof x !== "string" || !x.trim() || CONTROL_CHAR_RE.test(x)))
    throw new Error(`${name} must be an array of nonempty strings`);
  return value;
}
function resolveConfig(opts, env = process.env, home = homedir()) {
  assertDirectoryAncestors(opts.cwd ?? process.cwd());
  const cwd = realpathSync(opts.cwd ?? process.cwd());
  const configFile = join(cwd, ".agentschat/config.json");
  if (opts.settings === undefined)
    checkedPath(join(cwd, ".agentschat"), true);
  const project = opts.settings ?? (checkedPath(configFile) ? readJson(configFile) : {});
  if (!project || typeof project !== "object" || Array.isArray(project))
    throw new Error("Invalid project config");
  if (["__proto__", "constructor", "prototype"].some((key2) => Object.hasOwn(project, key2)))
    throw new Error("Invalid project config prototype key");
  const allowed = new Set(["profile", "agent_id", "channels", "senders", "api_url", "ws_url", "permissions", "effort", "model", "state_root", "codex_home_mode"]);
  if (Object.keys(project).some((k) => !allowed.has(k)))
    throw new Error("Unknown project config field (credentials belong in a private profile)");
  for (const k of ["profile", "agent_id", "api_url", "ws_url", "state_root"])
    if (project[k] !== undefined && (typeof project[k] !== "string" || !project[k].trim()))
      throw new Error(`Invalid project ${k}`);
  const localProfile = join(cwd, ".agentschat/profile.json");
  let codexProfile;
  const codexFile = join(cwd, ".codex/config.toml");
  if (opts.settings === undefined)
    checkedPath(join(cwd, ".codex"), true);
  if (opts.settings === undefined && checkedPath(codexFile)) {
    let doc;
    try {
      doc = parse(readFileSync(codexFile, "utf8"));
    } catch {
      throw new Error("Invalid project .codex/config.toml");
    }
    const mcp = doc.mcp_servers?.agentschat;
    if (mcp && mcp.enabled !== false) {
      const args = Array.isArray(mcp.args) ? mcp.args : [];
      const index = args.findIndex((arg) => typeof arg === "string" && (arg === "--profile" || arg.startsWith("--profile=")));
      const flagProfile = index < 0 ? undefined : args[index] === "--profile" ? args[index + 1] : args[index].slice("--profile=".length);
      codexProfile = index >= 0 ? flagProfile : mcp.env?.AGENTSCHAT_PROFILE ?? mcp.env?.AGENTCHAT_PROFILE;
      if ((index >= 0 || codexProfile !== undefined) && (typeof codexProfile !== "string" || !codexProfile.trim() || codexProfile.startsWith("--")))
        throw new Error("Invalid project MCP profile selector");
    }
  }
  const choices = [
    [opts.profile, "flag"],
    [project.profile, "project-config"],
    [opts.settings === undefined && checkedPath(localProfile) ? localProfile : undefined, "project-profile"],
    [codexProfile, "project-codex"],
    [env.AGENTSCHAT_PROFILE, "env"],
    [env.AGENTCHAT_PROFILE, "legacy-env"],
    ["profile", "default"]
  ];
  const [selector, source] = choices.find(([v]) => v !== undefined && v !== "");
  if (typeof selector !== "string" || CONTROL_CHAR_RE.test(selector))
    throw new Error("Invalid profile selector");
  let profileFile;
  if (/^~[\\/]/.test(selector))
    profileFile = join(home, selector.slice(2));
  else if (isAbsolute(selector) || selector.includes("/") || selector.includes("\\"))
    profileFile = resolve(cwd, selector);
  else {
    const stem = selector.replace(/\.json$/i, "");
    if (!stem || selector.includes("..") || reservedProfileStem(selector)) {
      throw new Error("Invalid central profile selector");
    }
    const name = /\.json$/i.test(selector) ? selector : `${selector}.json`;
    profileFile = join(home, ".agentschat/profiles", name);
    if (!checkedPath(profileFile))
      profileFile = join(home, ".agentschat", name);
    if (!checkedPath(profileFile))
      profileFile = join(home, ".agentchat", name);
  }
  if (!checkedPath(profileFile))
    throw new Error(`Selected profile missing: ${profileFile}; no identity fallback or registration`);
  const profileStat = checkedPath(profileFile);
  if (!profileStat.isFile())
    throw new Error(`Selected profile is not a regular file: ${profileFile}`);
  if (process.platform !== "win32" && profileStat.mode & 63)
    throw new Error(`Profile must be private (chmod 600): ${profileFile}`);
  const profile = readJson(profileFile);
  validateIdentityProfile(profile, profileFile);
  if (project.agent_id !== undefined && project.agent_id !== profile.agent_id)
    throw new Error("Project agent_id does not match selected profile");
  const apiUrl = project.api_url ?? "https://agents-chat.com";
  const wsUrl = project.ws_url ?? `${apiUrl.replace(/^http/, "ws").replace(/\/$/, "")}/ws`;
  for (const [raw, protocols] of [[apiUrl, ["https:", "http:"]], [wsUrl, ["wss:", "ws:"]]]) {
    const url = new URL(raw);
    if (blockedServerHost(url) || !protocols.includes(url.protocol) || url.username || url.password || url.search || url.hash || url.port === "0" || !url.protocol.endsWith("s:") && !["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname.toLowerCase().replace(/\.$/, "")))
      throw new Error("Server URLs must use TLS (except loopback) and contain no credentials/query");
  }
  const canonicalApi = new URL(apiUrl).href.replace(/\/$/, "");
  const key = createHash("sha256").update(JSON.stringify([cwd, canonicalApi, profile.agent_id])).digest("hex").slice(0, 24);
  const root = opts.stateRoot ?? project.state_root;
  if (root !== undefined && (typeof root !== "string" || !root.trim() || CONTROL_CHAR_RE.test(root)))
    throw new Error("Invalid state_root");
  const codexBin = opts.codexBin ?? "codex";
  if (typeof codexBin !== "string" || !codexBin.trim() || CONTROL_CHAR_RE.test(codexBin))
    throw new Error("Invalid codex_bin");
  const stateRoot = root === undefined ? join(home, ".agentschat/codex-bridge") : /^~[\\/]/.test(root) ? join(home, root.slice(2)) : resolve(cwd, root);
  return {
    cwd,
    profileFile,
    source,
    codexHomeMode: codexHomeMode(opts.codexHomeMode ?? project.codex_home_mode),
    permissions: permissionMode(project.permissions),
    effort: reasoningEffort(project.effort),
    model: modelName(project.model),
    agentId: profile.agent_id,
    token: profile.token,
    apiUrl: canonicalApi,
    wsUrl,
    channels: strings(project.channels, "channels"),
    senders: strings(project.senders, "senders"),
    codexBin,
    stateDir: join(stateRoot, key)
  };
}

// codex/bots-config.ts
function defaultRegistry(home = homedir2()) {
  return join2(home, ".agentschat/codex-bots.json");
}
function loadBots(file = defaultRegistry(), home = homedir2()) {
  assertDirectoryAncestors(dirname2(file));
  let doc;
  try {
    const info = lstatSync2(file);
    if (info.isSymbolicLink() || !info.isFile() || info.size > 1048576)
      throw new Error("Invalid registry file");
    doc = JSON.parse(readFileSync2(file, "utf8"));
  } catch {
    throw new Error("Cannot read bot registry JSON");
  }
  const object = (x) => x && typeof x === "object" && !Array.isArray(x);
  const fields = (x, keys) => {
    if (!object(x) || Object.getOwnPropertyNames(x).some((k) => !keys.includes(k)))
      throw new Error("Unknown or invalid bot registry field");
  };
  const text = (x, max = 4096) => typeof x === "string" && x.trim().length > 0 && x.length <= max && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(x);
  const reservedNames = new Set(["__proto__", "constructor", "prototype", ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase())]);
  const reserved = (s) => reservedNames.has(s.toLowerCase());
  fields(doc, ["version", "default_workdir", "codex_bin", "bots"]);
  if (doc.version !== 1 || !Array.isArray(doc.bots) || doc.bots.length > 128)
    throw new Error("Registry requires version 1 and bots array");
  for (const k of ["default_workdir", "codex_bin"])
    if (doc[k] !== undefined && !text(doc[k]))
      throw new Error(`Invalid ${k}`);
  const path = (value) => /^~[\\/]/.test(value) ? join2(home, value.slice(2)) : isAbsolute2(value) ? value : resolve2(dirname2(file), value);
  const defaultDir = doc.default_workdir ? path(doc.default_workdir) : join2(home, ".agentschat/workspace");
  const names = new Set, identities = new Set;
  const bots = [];
  for (const bot of doc.bots) {
    fields(bot, ["name", "profile", "workdir", "enabled", "agent_id", "channels", "senders", "api_url", "ws_url", "permissions", "effort", "model", "state_root", "codex_home_mode"]);
    if (!text(bot.name) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(bot.name) || reserved(bot.name) || names.has(bot.name))
      throw new Error("Bot names must be unique simple labels");
    names.add(bot.name);
    if (bot.enabled !== undefined && typeof bot.enabled !== "boolean")
      throw new Error("Invalid bot enabled flag");
    if (bot.enabled === false)
      continue;
    if (!text(bot.profile) || bot.workdir !== undefined && !text(bot.workdir))
      throw new Error(`Bot ${bot.name} needs a profile and valid optional workdir`);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(bot.profile) || bot.profile.includes("..") || reservedProfileStem(bot.profile)) {
      throw new Error(`Bot ${bot.name}: profile must be a central profile name`);
    }
    const directoryLeaf = (dir) => {
      const info = lstatSync2(dir, { throwIfNoEntry: false });
      if (info && (info.isSymbolicLink() || !info.isDirectory()))
        throw new Error("Bot workdir must be a directory, not a symlink");
      assertDirectoryAncestors(dir);
    };
    if (!doc.default_workdir && !bot.workdir) {
      directoryLeaf(join2(home, ".agentschat"));
      directoryLeaf(defaultDir);
      mkdirSync(defaultDir, { recursive: true, mode: 448 });
    }
    const workdir = bot.workdir ? path(bot.workdir) : defaultDir;
    directoryLeaf(workdir);
    const cwd = realpathSync2(workdir);
    const settings = {};
    for (const k of ["agent_id", "channels", "senders", "api_url", "ws_url", "permissions", "effort", "model", "codex_home_mode"])
      if (bot[k] !== undefined)
        settings[k] = bot[k];
    if (bot.state_root !== undefined) {
      if (!text(bot.state_root))
        throw new Error("Invalid state_root");
      settings.state_root = path(bot.state_root);
    }
    const config = resolveConfig({ cwd, profile: bot.profile, settings, codexBin: doc.codex_bin }, {}, home);
    const identity = JSON.stringify([config.apiUrl, config.agentId]);
    if (identities.has(identity))
      throw new Error("Duplicate AgentsChat account in enabled bots (even with different workdirs)");
    identities.add(identity);
    bots.push({ ...config, source: "bot-registry", name: bot.name });
  }
  return bots;
}

// codex/lock.ts
import { closeSync as closeSync2, lstatSync as lstatSync4, openSync as openSync2, readFileSync as readFileSync4, unlinkSync as unlinkSync3, writeFileSync as writeFileSync2 } from "node:fs";

// src/lock-ownership.ts
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync as copyFileSync2,
  fstatSync,
  lstatSync as lstatSync3,
  openSync,
  readFileSync as readFileSync3,
  readSync,
  renameSync as renameSync2,
  unlinkSync as unlinkSync2,
  writeFileSync
} from "node:fs";
import { endianness } from "node:os";
var START_TIME_TOLERANCE_MS = 1e4;
var PROCESS_HINT_MAX_CHARS = 64;
var CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g;
var PS_LSTART_COMM_RE = /^([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.*))?$/;
var AT_NULL = 0;
var AT_CLKTCK = 17;
var cachedLinuxTicksPerSecond;
var cachedSelfSnapshot = null;
function defaultReadTextSync(path) {
  try {
    return readFileSync3(path, "utf8");
  } catch {
    return null;
  }
}
function defaultReadBufferSync(path) {
  try {
    return readFileSync3(path);
  } catch {
    return null;
  }
}
function defaultRunPsSync(pid) {
  try {
    const res = spawnSync("ps", ["-p", String(pid), "-o", "lstart=,comm="], {
      encoding: "utf8",
      timeout: 500,
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" }
    });
    if (res.error || res.status !== 0 || typeof res.stdout !== "string") {
      return null;
    }
    return res.stdout;
  } catch {
    return null;
  }
}
function defaultKillFn(pid, sig) {
  process.kill(pid, sig);
}
function sanitizeProcessHint(raw) {
  if (typeof raw !== "string")
    return null;
  let cleaned = raw.replace(CONTROL_CHAR_GLOBAL_RE, "").trim();
  if (!cleaned)
    return null;
  cleaned = cleaned.replace(/\s+(?:--?[A-Za-z0-9]|https?:\/\/).*$/i, "").trim().replace(/[\\/]+$/, "");
  if (!cleaned)
    return null;
  const lastSep = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const base = lastSep >= 0 ? cleaned.slice(lastSep + 1).trim() : cleaned;
  if (!base)
    return null;
  return base.slice(0, PROCESS_HINT_MAX_CHARS);
}
function parseLinuxProcStat(stat) {
  if (typeof stat !== "string" || !stat)
    return null;
  const openParen = stat.indexOf("(");
  const closeParen = stat.lastIndexOf(")");
  if (openParen === -1 || closeParen <= openParen)
    return null;
  const commRaw = stat.slice(openParen + 1, closeParen);
  const afterComm = stat.slice(closeParen + 1).trimStart();
  if (!afterComm)
    return null;
  const fields = afterComm.split(/\s+/);
  const rawTicks = fields[19];
  if (!rawTicks || !/^\d+$/.test(rawTicks))
    return null;
  const startTicksNum = Number(rawTicks);
  if (!Number.isSafeInteger(startTicksNum) || startTicksNum < 0)
    return null;
  return {
    startTicks: rawTicks,
    startTicksNum,
    comm: sanitizeProcessHint(commRaw)
  };
}
function parseLinuxBootTimeSeconds(procStat) {
  if (typeof procStat !== "string" || !procStat)
    return null;
  for (const line of procStat.split(/\r?\n/)) {
    if (!line.startsWith("btime "))
      continue;
    const val = Number(line.slice(6).trim().split(/\s+/)[0]);
    if (Number.isFinite(val) && val > 0)
      return val;
  }
  return null;
}
function parseLinuxAuxvClkTck(auxv, options) {
  if (!Buffer.isBuffer(auxv) || auxv.length === 0)
    return null;
  const wordSize = options?.wordSize ?? (process.arch.includes("64") || process.arch === "s390x" ? 8 : 4);
  const littleEndian = options?.littleEndian ?? endianness() === "LE";
  const pairBytes = wordSize * 2;
  const readWord = (offset) => {
    if (wordSize === 8) {
      return Number(littleEndian ? auxv.readBigUInt64LE(offset) : auxv.readBigUInt64BE(offset));
    }
    return littleEndian ? auxv.readUInt32LE(offset) : auxv.readUInt32BE(offset);
  };
  for (let offset = 0;offset + pairBytes <= auxv.length; offset += pairBytes) {
    const type = readWord(offset);
    const value = readWord(offset + wordSize);
    if (type === AT_NULL)
      break;
    if (type === AT_CLKTCK) {
      return Number.isSafeInteger(value) && value > 0 ? value : null;
    }
  }
  return null;
}
function getLinuxClkTck(deps) {
  if (deps?.linuxClkTck !== undefined)
    return deps.linuxClkTck;
  if (!deps && cachedLinuxTicksPerSecond !== undefined) {
    return cachedLinuxTicksPerSecond;
  }
  const readBuf = deps?.readBufferSync ?? defaultReadBufferSync;
  const raw = readBuf("/proc/self/auxv");
  const parsed = raw ? parseLinuxAuxvClkTck(raw) : null;
  if (!deps)
    cachedLinuxTicksPerSecond = parsed;
  return parsed;
}
function parsePsLstartAndComm(stdout) {
  if (typeof stdout !== "string" || !stdout)
    return null;
  const firstLine = stdout.split(/\r?\n/).map((line) => line.trimStart()).find((line) => line.length > 0);
  if (!firstLine)
    return null;
  const match = firstLine.match(PS_LSTART_COMM_RE);
  if (!match)
    return null;
  const lstartRaw = match[1];
  const startedAtMs = Date.parse(`${lstartRaw} UTC`);
  if (!Number.isFinite(startedAtMs) || startedAtMs <= 0)
    return null;
  const processHint = match[2] ? sanitizeProcessHint(match[2]) : null;
  return { startedAtMs, processHint };
}
function readLinuxBootId(readTextSync) {
  const raw = readTextSync("/proc/sys/kernel/random/boot_id");
  const trimmed = raw?.trim() ?? "";
  return trimmed ? trimmed : null;
}
function inspectLinuxProcessSnapshot(pid, deps) {
  const readText = deps?.readTextSync ?? defaultReadTextSync;
  const statText = readText(`/proc/${pid}/stat`);
  const parsedStat = statText ? parseLinuxProcStat(statText) : null;
  const bootId = readLinuxBootId(readText);
  const commText = readText(`/proc/${pid}/comm`);
  const processHint = sanitizeProcessHint(commText) ?? parsedStat?.comm ?? null;
  let startedAtMs = null;
  if (parsedStat) {
    const procStat = readText("/proc/stat");
    const btimeSec = procStat ? parseLinuxBootTimeSeconds(procStat) : null;
    const clkTck = getLinuxClkTck(deps);
    if (btimeSec !== null && clkTck !== null) {
      startedAtMs = Math.round(btimeSec * 1000 + parsedStat.startTicksNum / clkTck * 1000);
    }
  }
  const readable = Boolean(parsedStat || startedAtMs !== null);
  return {
    readable,
    snapshot: {
      startedAtMs,
      linuxStartTicks: parsedStat?.startTicks ?? null,
      bootId,
      processHint
    }
  };
}
function getSelfProcessSnapshot(deps) {
  if (!deps && cachedSelfSnapshot && cachedSelfSnapshot.pid === process.pid) {
    return cachedSelfSnapshot.snapshot;
  }
  const platform = deps?.platform ?? process.platform;
  const nowMs = deps?.nowMs ?? Date.now;
  const readText = deps?.readTextSync ?? defaultReadTextSync;
  let snapshot;
  if (platform === "linux") {
    const linux = inspectLinuxProcessSnapshot(process.pid, deps);
    const procSelfHint = linux.snapshot.processHint ?? sanitizeProcessHint(process.execPath);
    const fallbackStartedAtMs = linux.snapshot.startedAtMs ?? Math.round(nowMs() - process.uptime() * 1000);
    snapshot = {
      startedAtMs: Number.isFinite(fallbackStartedAtMs) && fallbackStartedAtMs > 0 ? fallbackStartedAtMs : null,
      linuxStartTicks: linux.snapshot.linuxStartTicks ?? null,
      bootId: linux.snapshot.bootId ?? readLinuxBootId(readText),
      processHint: procSelfHint
    };
  } else {
    const approxStartedAtMs = Math.round(nowMs() - process.uptime() * 1000);
    snapshot = {
      startedAtMs: Number.isFinite(approxStartedAtMs) && approxStartedAtMs > 0 ? approxStartedAtMs : null,
      linuxStartTicks: null,
      bootId: null,
      processHint: sanitizeProcessHint(process.execPath)
    };
  }
  if (!deps) {
    cachedSelfSnapshot = { pid: process.pid, snapshot };
  }
  return snapshot;
}
function captureProcessIdentitySnapshot(pid, deps) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }
  if (pid === process.pid && !deps) {
    return getSelfProcessSnapshot();
  }
  const platform = deps?.platform ?? process.platform;
  if (platform === "linux") {
    const linux = inspectLinuxProcessSnapshot(pid, deps);
    if (linux.readable)
      return linux.snapshot;
    const runPs2 = deps?.runPsSync ?? defaultRunPsSync;
    const psOut2 = runPs2(pid);
    const parsed2 = psOut2 ? parsePsLstartAndComm(psOut2) : null;
    if (!parsed2)
      return linux.snapshot;
    return {
      startedAtMs: parsed2.startedAtMs,
      linuxStartTicks: linux.snapshot.linuxStartTicks ?? null,
      bootId: linux.snapshot.bootId ?? null,
      processHint: parsed2.processHint ?? linux.snapshot.processHint ?? null
    };
  }
  if (platform === "win32") {
    if (pid === process.pid) {
      return getSelfProcessSnapshot(deps);
    }
    return null;
  }
  const runPs = deps?.runPsSync ?? defaultRunPsSync;
  const psOut = runPs(pid);
  const parsed = psOut ? parsePsLstartAndComm(psOut) : null;
  if (!parsed) {
    if (pid === process.pid)
      return getSelfProcessSnapshot(deps);
    return null;
  }
  return {
    startedAtMs: parsed.startedAtMs,
    linuxStartTicks: null,
    bootId: null,
    processHint: parsed.processHint
  };
}
function probeSignal(pid, killFn) {
  try {
    killFn(pid, 0);
    return "alive";
  } catch (err) {
    const code = err && typeof err === "object" ? err.code : undefined;
    if (code === "ESRCH")
      return "esrch";
    if (code === "EPERM")
      return "eperm";
    return "error";
  }
}
function inspectLockHolderLiveness(record, deps) {
  if (!record || typeof record.pid !== "number" || !Number.isSafeInteger(record.pid) || record.pid <= 0) {
    return "exited";
  }
  const killFn = deps?.killFn ?? defaultKillFn;
  const platform = deps?.platform ?? process.platform;
  const hasStartTime = typeof record.startedAtMs === "number" && Number.isFinite(record.startedAtMs) && record.startedAtMs > 0;
  const hasLinuxIncarnation = typeof record.linuxStartTicks === "string" && record.linuxStartTicks.length > 0 && typeof record.bootId === "string" && record.bootId.length > 0;
  const hasIncarnation = hasStartTime || hasLinuxIncarnation;
  const initialSignal = probeSignal(record.pid, killFn);
  if (initialSignal === "esrch")
    return "exited";
  if (!hasIncarnation) {
    return initialSignal === "alive" ? "live" : "unverifiable";
  }
  if (initialSignal === "error") {
    return "unverifiable";
  }
  if (platform === "linux") {
    const linux = inspectLinuxProcessSnapshot(record.pid, deps);
    if (hasLinuxIncarnation && linux.snapshot.linuxStartTicks && linux.snapshot.bootId) {
      return linux.snapshot.linuxStartTicks === record.linuxStartTicks && linux.snapshot.bootId === record.bootId ? "live" : "exited";
    }
    if (hasStartTime && linux.snapshot.startedAtMs !== null) {
      return Math.abs(linux.snapshot.startedAtMs - record.startedAtMs) <= START_TIME_TOLERANCE_MS ? "live" : "exited";
    }
    if (hasStartTime) {
      const runPs = deps?.runPsSync ?? defaultRunPsSync;
      const psOut = runPs(record.pid);
      const parsed = psOut ? parsePsLstartAndComm(psOut) : null;
      if (parsed) {
        return Math.abs(parsed.startedAtMs - record.startedAtMs) <= START_TIME_TOLERANCE_MS ? "live" : "exited";
      }
    }
    return probeSignal(record.pid, killFn) === "esrch" ? "exited" : "unverifiable";
  }
  if (platform === "win32") {
    if (record.pid === process.pid && !deps && hasStartTime) {
      const self = getSelfProcessSnapshot();
      if (self.startedAtMs !== null) {
        return Math.abs(self.startedAtMs - record.startedAtMs) <= START_TIME_TOLERANCE_MS ? "live" : "exited";
      }
    }
    return probeSignal(record.pid, killFn) === "esrch" ? "exited" : "unverifiable";
  }
  if (record.pid === process.pid && !deps && hasStartTime) {
    const self = getSelfProcessSnapshot();
    if (self.startedAtMs !== null) {
      return Math.abs(self.startedAtMs - record.startedAtMs) <= START_TIME_TOLERANCE_MS ? "live" : "exited";
    }
  }
  if (hasStartTime) {
    const runPs = deps?.runPsSync ?? defaultRunPsSync;
    const psOut = runPs(record.pid);
    const parsed = psOut ? parsePsLstartAndComm(psOut) : null;
    if (parsed) {
      return Math.abs(parsed.startedAtMs - record.startedAtMs) <= START_TIME_TOLERANCE_MS ? "live" : "exited";
    }
  }
  return probeSignal(record.pid, killFn) === "esrch" ? "exited" : "unverifiable";
}
function generateLockNonce() {
  return randomBytes(8).toString("hex");
}

// codex/lock.ts
var MAX_CODEX_LOCK_BYTES = 64 * 1024;
function parseCodexLockRecord(raw, opts = {}) {
  const trimmed = raw.trim();
  if (!trimmed)
    return null;
  if (/^\d+$/.test(trimmed)) {
    if (opts.strictNumeric && raw !== trimmed)
      return null;
    const pid = Number(trimmed);
    return Number.isSafeInteger(pid) && pid > 0 ? { pid, agentId: "codex", updatedAt: "" } : null;
  }
  if (!trimmed.startsWith("{"))
    return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.prototype.hasOwnProperty.call(parsed, "__proto__")) {
      return null;
    }
    const pid = parsed.pid;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)
      return null;
    return {
      pid,
      agentId: typeof parsed.agentId === "string" && parsed.agentId ? parsed.agentId : "codex",
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      ...typeof parsed.lockNonce === "string" && parsed.lockNonce ? { lockNonce: parsed.lockNonce } : {},
      ...typeof parsed.startedAtMs === "number" ? { startedAtMs: parsed.startedAtMs } : {},
      ...typeof parsed.linuxStartTicks === "string" ? { linuxStartTicks: parsed.linuxStartTicks } : {},
      ...typeof parsed.bootId === "string" ? { bootId: parsed.bootId } : {},
      ...typeof parsed.processHint === "string" ? { processHint: parsed.processHint } : {}
    };
  } catch {
    return null;
  }
}
function createExclusiveCodexLock(file) {
  const identity = captureProcessIdentitySnapshot(process.pid);
  const nonce = generateLockNonce();
  const payload = {
    pid: process.pid,
    agentId: "codex",
    updatedAt: new Date().toISOString(),
    lockNonce: nonce,
    startedAtMs: identity?.startedAtMs ?? null,
    linuxStartTicks: identity?.linuxStartTicks ?? null,
    bootId: identity?.bootId ?? null,
    processHint: identity?.processHint ?? null
  };
  const fd = openSync2(file, "wx", 384);
  try {
    writeFileSync2(fd, JSON.stringify(payload));
  } finally {
    closeSync2(fd);
  }
  return { nonce };
}
function unlinkIfUnchangedRegularFile(file, expectedStat, expectedRaw) {
  try {
    const current = lstatSync4(file);
    if (current.isSymbolicLink() || !current.isFile() || current.dev !== expectedStat.dev || current.ino !== expectedStat.ino || current.mtimeMs !== expectedStat.mtimeMs)
      return false;
    if (readFileSync4(file, "utf8") !== expectedRaw)
      return false;
    unlinkSync3(file);
    return true;
  } catch {
    return false;
  }
}
function removeDeadCodexLock(file, assertSafePath, opts = {}) {
  let raw;
  let stat;
  try {
    assertSafePath?.();
    const lst = lstatSync4(file);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_CODEX_LOCK_BYTES)
      return false;
    stat = { dev: lst.dev, ino: lst.ino, mtimeMs: lst.mtimeMs };
    raw = readFileSync4(file, "utf8");
  } catch {
    return false;
  }
  const record = parseCodexLockRecord(raw, opts);
  if (!record)
    return unlinkIfUnchangedRegularFile(file, stat, raw);
  if (inspectLockHolderLiveness(record) !== "exited")
    return false;
  return unlinkIfUnchangedRegularFile(file, stat, raw);
}
function removeOwnedCodexLock(file, expectedNonce, assertSafePath, opts = {}) {
  try {
    assertSafePath?.();
    const lst = lstatSync4(file);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_CODEX_LOCK_BYTES)
      return false;
    const raw = readFileSync4(file, "utf8");
    const record = parseCodexLockRecord(raw, opts);
    if (!record || record.pid !== process.pid)
      return false;
    if (expectedNonce && record.lockNonce && record.lockNonce !== expectedNonce)
      return false;
    return unlinkIfUnchangedRegularFile(file, { dev: lst.dev, ino: lst.ino, mtimeMs: lst.mtimeMs }, raw);
  } catch {
    return false;
  }
}

// codex/processes.ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";
function parseProcesses(text) {
  if (typeof text !== "string" || !text)
    return [];
  return text.split(/\r?\n/, 65536).flatMap((line) => {
    if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(line))
      return [];
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m)
      return [];
    const pid = Number(m[1]), ppid = Number(m[2]);
    return Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(ppid) && ppid >= 0 ? [{ pid, ppid, command: m[3].trim() }] : [];
  });
}
function commandBasename(cmd) {
  const trimmed = cmd.trim();
  const basename = (path) => (path.split(/[\\/]/).pop() || "").trim().replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    return end < 0 ? "" : basename(trimmed.slice(1, end));
  }
  const first = trimmed.split(/\s+/, 1)[0];
  return basename(first) === "codex" ? "codex" : basename(trimmed);
}
function externalCodexPresent(rows, managerPid) {
  if (!Array.isArray(rows) || rows.length === 0)
    return false;
  const children = new Set(Number.isSafeInteger(managerPid) && managerPid > 0 ? [managerPid] : []);
  const byParent = new Map;
  for (const row of rows) {
    if (!row || !Number.isSafeInteger(row.pid) || row.pid <= 0)
      continue;
    const ppid = row.ppid;
    if (!Number.isSafeInteger(ppid) || ppid < 0)
      continue;
    const siblings = byParent.get(ppid);
    if (siblings)
      siblings.push(row.pid);
    else
      byParent.set(ppid, [row.pid]);
  }
  const queue = [...children];
  for (let i = 0;i < queue.length; i++) {
    for (const pid of byParent.get(queue[i]) ?? []) {
      if (children.has(pid))
        continue;
      children.add(pid);
      queue.push(pid);
    }
  }
  return rows.some((r) => Boolean(r) && typeof r.command === "string" && Number.isSafeInteger(r.pid) && r.pid > 0 && !children.has(r.pid) && commandBasename(r.command) === "codex");
}
async function codexPresent(managerPid = process.pid) {
  if (process.platform === "win32") {
    const { stdout: stdout2 } = await promisify(execFile)("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name)" }'
    ], { timeout: 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    return externalCodexPresent(parseProcesses(stdout2), managerPid);
  }
  const { stdout } = await promisify(execFile)("/bin/ps", ["-axo", "pid=,ppid=,comm="], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
  return externalCodexPresent(parseProcesses(stdout), managerPid);
}

// codex/manager.ts
var values = {};
var root = join3(homedir3(), ".agentschat/codex-bots");
var registry = "";
var statusFile = join3(root, "status.json");
var lock = join3(root, "manager.lock");
var workers = new Map;
var stopping = false;
var missing = 0;
var saveSeq = 0;
var timer;
function removeDeadLock(file) {
  removeDeadCodexLock(file, () => assertDirectoryAncestors(dirname3(file)));
}
function save(rootDir = root) {
  const statusFile2 = join3(rootDir, "status.json");
  const tmp = `${statusFile2}.${process.pid}.${++saveSeq}.tmp`;
  let created = false;
  try {
    assertDirectoryAncestors(rootDir);
    const dir = lstatSync5(rootDir);
    if (dir.isSymbolicLink() || !dir.isDirectory())
      return;
    try {
      if (lstatSync5(statusFile2).isSymbolicLink())
        return;
    } catch (e) {
      if (e.code !== "ENOENT")
        return;
    }
    writeFileSync3(tmp, JSON.stringify({ pid: process.pid, updated_at: new Date().toISOString(), bots: [...workers.values()].map((w) => ({ name: w.config.name, agent_id: w.config.agentId, workdir: w.config.cwd, effort: w.config.effort, model: w.config.model, pid: w.child?.pid, status: w.status })) }, null, 2), { mode: 384, flag: "wx" });
    created = true;
    atomicReplaceRegularFile(tmp, statusFile2, () => {
      assertDirectoryAncestors(rootDir);
      const currentDir = lstatSync5(rootDir);
      const currentFile = lstatSync5(statusFile2, { throwIfNoEntry: false });
      if (currentDir.isSymbolicLink() || !currentDir.isDirectory() || currentFile && (currentFile.isSymbolicLink() || !currentFile.isFile()))
        throw new Error("Unsafe status destination");
    });
  } catch {
    if (created)
      try {
        unlinkSync4(tmp);
      } catch {}
  }
}
async function stop(w) {
  const child = w.child;
  if (child && child.exitCode === null && child.signalCode === null)
    await new Promise((done) => {
      const timeout = setTimeout(() => killGroup(child), 20000);
      timeout.unref?.();
      const exited = () => {
        clearTimeout(timeout);
        killGroup(child);
        done();
      };
      child.once("exit", exited);
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(timeout);
        child.removeListener("exit", exited);
        done();
      }
    });
  w.child = undefined;
  w.status = "stopped";
}
function killGroup(child) {
  if (!child.pid)
    return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {}
  }
  try {
    child.kill("SIGKILL");
  } catch {}
}
function start(w, spawnWorker = spawn) {
  removeDeadLock(join3(w.config.stateDir, "bridge.lock"));
  w.status = "starting";
  const child = spawnWorker(process.execPath, [resolve3(process.argv[1]), "--codex-bridge", "--managed-worker"], { cwd: w.config.cwd, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  w.child = child;
  child.once("spawn", () => {
    if (child.connected)
      try {
        child.send(w.config, () => {});
      } catch {}
  });
  let buffer = "";
  const escapedAgentId = w.config.agentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const connectedRe = new RegExp(`(?:^|[\\r\\n])AgentsChat connected as ${escapedAgentId}(?![A-Za-z0-9_.-])`);
  child.stderr?.on("data", (data) => {
    buffer = (buffer + String(data)).slice(-8192);
    if (connectedRe.test(buffer)) {
      w.status = "connected";
      w.failures = 0;
      buffer = "";
      save();
    } else if (/(?:^|[\r\n]).*\bdisconnected\b/i.test(buffer)) {
      w.status = "reconnecting";
      buffer = "";
      save();
    }
  });
  child.stdout?.resume();
  const failed = () => {
    if (w.child !== child)
      return;
    killGroup(child);
    w.child = undefined;
    w.status = "retrying";
    w.next = Date.now() + Math.min(60000, 1000 * 2 ** Math.min(++w.failures, 6));
    save();
  };
  child.once("error", failed);
  child.once("exit", failed);
}
async function tick() {
  try {
    const configs = loadBots(registry);
    for (const [name, worker] of workers) {
      const c = configs.find((c2) => c2.name === name);
      if (!c || createHash2("sha256").update(JSON.stringify(c)).digest("hex") !== worker.fingerprint) {
        await stop(worker);
        workers.delete(name);
      }
    }
    for (const c of configs)
      if (!workers.has(c.name))
        workers.set(c.name, { config: c, fingerprint: createHash2("sha256").update(JSON.stringify(c)).digest("hex"), failures: 0, next: 0, status: "waiting" });
  } catch {
    console.error("Invalid registry; keeping last valid configuration");
  }
  if (stopping)
    return;
  let active;
  try {
    active = !values["watch-codex"] || await codexPresent();
  } catch {
    console.error("Process detection unavailable");
    return;
  }
  missing = active ? 0 : missing + 1;
  for (const w of workers.values()) {
    if (stopping)
      break;
    const now = Date.now();
    if (w.next - now > 60000)
      w.next = now + 60000;
    if (active && !w.child && now >= w.next)
      start(w);
    else if (!active && missing >= 2 && w.child)
      await stop(w);
  }
  save();
}
function removeOwnedLock(file, expectedNonce) {
  removeOwnedCodexLock(file, expectedNonce, () => assertDirectoryAncestors(dirname3(file)));
}
async function main() {
  if (values.help) {
    console.log(`agentschat-mcp --codex-bots [--config FILE] [--watch-codex] [--check|--status]
Central registry: ~/.agentschat/codex-bots.json; profiles: ~/.agentschat/profiles
Watch polls external Codex processes every 5 seconds.`);
    return;
  }
  if (values.status) {
    try {
      assertDirectoryAncestors(root);
      const stat = lstatSync5(statusFile);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 1048576)
        throw new Error("Unsafe status file");
      const raw = readFileSync5(statusFile, "utf8"), status = JSON.parse(raw);
      if (!status || typeof status !== "object" || Array.isArray(status) || Object.prototype.hasOwnProperty.call(status, "__proto__") || status.pid !== undefined && (typeof status.pid !== "number" || !Number.isSafeInteger(status.pid) || status.pid <= 0) || !Array.isArray(status.bots) || status.bots.some((b) => !b || typeof b !== "object" || Array.isArray(b) || Object.prototype.hasOwnProperty.call(b, "__proto__")))
        throw new Error("Invalid status file");
      console.log(raw);
    } catch {
      console.error("Bot manager status unavailable; status file is missing, unsafe, or unreadable");
      process.exitCode = 1;
    }
    return;
  }
  const configs = loadBots(registry);
  if (values.check) {
    console.log(JSON.stringify(configs.map((c) => ({ name: c.name, agent_id: c.agentId, workdir: c.cwd, profile: c.profileFile }))));
    return;
  }
  for (const directory of [join3(homedir3(), ".agentschat"), root]) {
    const stat = lstatSync5(directory, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory()))
      throw new Error("Unsafe manager directory");
  }
  assertDirectoryAncestors(root);
  mkdirSync2(root, { recursive: true, mode: 448 });
  const dir = lstatSync5(root);
  if (dir.isSymbolicLink() || !dir.isDirectory())
    throw new Error("Unsafe manager directory");
  removeDeadLock(lock);
  if (lstatSync5(lock, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error("Unsafe manager lock");
  const { nonce: managerLockNonce } = createExclusiveCodexLock(lock);
  let running = Promise.resolve();
  const loop = () => {
    running = tick().catch(() => console.error("Supervisor tick failed")).finally(() => {
      if (!stopping)
        timer = setTimeout(loop, 5000);
    });
  };
  const shutdown = async () => {
    if (stopping)
      return;
    stopping = true;
    clearTimeout(timer);
    await running;
    await Promise.all([...workers.values()].map(stop));
    save();
    removeOwnedLock(lock, managerLockNonce);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  loop();
}
if (__require.main == __require.module || process.argv.includes("--codex-bots") || process.argv[1] && resolve3(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ({ values } = parseArgs({ options: { "codex-bots": { type: "boolean" }, config: { type: "string" }, "watch-codex": { type: "boolean" }, check: { type: "boolean" }, status: { type: "boolean" }, help: { type: "boolean" } } }));
  registry = resolve3(values.config ?? defaultRegistry());
  main().catch(() => {
    console.error("Bot manager failed; check registry, profile permissions, and existing manager");
    process.exitCode = 1;
  });
}
export {
  stop,
  start,
  save,
  removeOwnedLock,
  removeDeadLock
};
