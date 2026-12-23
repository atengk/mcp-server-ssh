/**
 * 敏感凭据脱敏清洗引擎 (Credential Sanitizer)
 *
 * 实施零机密泄露不变量 (Zero-Secret Invariant) 与 ADR-0014 / ADR-0020
 *
 * @author Ateng
 * @since 2026-10-14
 */

import crypto from "node:crypto";

/**
 * 默认识别的敏感键名模式列表 (大小写不敏感匹配)
 */
const SENSITIVE_KEY_PATTERNS = [
  /password/i,
  /sudopassword/i,
  /privatekey/i,
  /passphrase/i,
  /token/i,
  /secret/i,
  /auth/i,
  /apikey/i,
  /api_key/i,
  /credential/i,
  /access_key/i,
];

/**
 * 文件正文或补丁内容字段集合：审计落盘改记字节数与 SHA-256 摘要，杜绝机密配置文件落盘与日志膨胀
 */
const CONTENT_DIGEST_KEYS = new Set<string>([
  "content",
  "targetContent",
  "replacementContent",
]);

/**
 * 判断指定属性键名是否包含机密字段
 *
 * @param key 对象的属性名
 * @return 是否属于敏感属性
 */
function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

/**
 * 将长文本/文件正文转换为不可逆安全摘要对象
 */
function toRedactedDigest(value: string): { redacted: true; bytes: number; sha256: string } {
  const buf = Buffer.from(value, "utf-8");
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  return {
    redacted: true,
    bytes: buf.length,
    sha256,
  };
}

/**
 * 对命令行文本、PTY 输入或异常错误消息中的常见内联凭据与内嵌私钥执行模式识别与遮蔽
 *
 * @param text 原始命令行、交互输入或错误文本
 * @return 清洗后的安全文本
 */
export function sanitizeCommand(text: string): string {
  if (!text || typeof text !== "string") {
    return text;
  }

  let sanitized = text;

  // 1. 擦除内嵌 PEM / OpenSSH 私钥多行块
  sanitized = sanitized.replace(
    /-----BEGIN [A-Z0-9_\s-]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9_\s-]+ PRIVATE KEY-----/gi,
    "[REDACTED_PRIVATE_KEY]"
  );

  // 2. 擦除 mysql / mysqldump 等工具内联 -p <password> 与紧贴式 -p<password>（前置空白边界避免误伤 --password）
  sanitized = sanitized.replace(
    /\b(mysql(?:dump)?\s+[^;&|]*?\s-p\s+)([^\s"';&|]+)/gi,
    "$1[REDACTED]"
  );
  sanitized = sanitized.replace(
    /\b(mysql(?:dump)?\s+[^;&|]*?\s-p)(?![\s"';&|]|$)(?:(?:"[^"]*")|(?:'[^']*')|(?:[^\s"';&|]+))/gi,
    "$1[REDACTED]"
  );

  // 3. 擦除 --password=xxx / --password xxx / --token / --secret / --passphrase 参数
  sanitized = sanitized.replace(
    /(--(?:password|passphrase|secret|token)[=\s]+)(?:(?:"[^"]*")|(?:'[^']*')|(?:[^\s;&|]+))/gi,
    "$1[REDACTED]"
  );

  // 4. 擦除 redis-cli -a <password> 与 --pass <password>
  sanitized = sanitized.replace(
    /\b(redis-cli\s+[^;&|]*?-a\s+)([^\s"';&|]+)/gi,
    "$1[REDACTED]"
  );

  // 5. 擦除 curl -u user:password
  sanitized = sanitized.replace(/(-u\s+[a-zA-Z0-9_.-]+:)([^\s"';&|]+)/g, "$1[REDACTED]");

  // 6. 擦除 HTTP Authorization / x-api-key 请求头内联凭据
  sanitized = sanitized.replace(
    /(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)([^\s"';&|]+)/gi,
    "$1[REDACTED]"
  );
  sanitized = sanitized.replace(
    /(x-api-key\s*:\s*)([^\s"';&|]+)/gi,
    "$1[REDACTED]"
  );

  // 7. 擦除 URL 内嵌用户名密码 (https://user:pass@host) 与查询参数 token/password/api_key
  sanitized = sanitized.replace(
    /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/g,
    "$1[REDACTED]$3"
  );
  sanitized = sanitized.replace(
    /([?&](?:token|access_token|api_key|apikey|password|secret)=)([^&\s"']+)/gi,
    "$1[REDACTED]"
  );

  // 8. 擦除 export 与行内前置敏感环境变量赋值 (如 export API_TOKEN=... / PGPASSWORD=xxx psql)
  sanitized = sanitized.replace(
    /((?:export\s+)?\b[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|APIKEY|PWD|AUTH|CREDENTIAL|PASS)[A-Za-z0-9_]*=)(?:(?:"[^"]*")|(?:'[^']*')|(?:[^\s;&|]+))/gi,
    "$1[REDACTED]"
  );

  return sanitized;
}

/**
 * 脱敏清洗异常或工具返回错误消息（sanitizeCommand 的语义化别名）
 */
export function sanitizeErrorMessage(message: string | undefined): string | undefined {
  if (!message) {
    return message;
  }
  return sanitizeCommand(message);
}

/**
 * 递归遍历对象树并擦除机密凭据键值、内联命令/输入凭据及敏感文件正文
 *
 * @param params 待脱敏的参数、对象或数组
 * @param visited 循环引用防爆检测集合
 * @return 深度克隆且脱敏后的安全副本
 */
export function sanitizeParams(params: unknown, visited = new WeakSet<object>()): unknown {
  // 1. 处理空值与基元类型
  if (params === null || typeof params !== "object") {
    return params;
  }

  // 2. 防御循环引用导致栈溢出
  if (visited.has(params as object)) {
    return "[Circular]";
  }
  visited.add(params as object);

  // 3. 处理数组类型
  if (Array.isArray(params)) {
    return params.map((item) => sanitizeParams(item, visited));
  }

  // 4. 处理普通对象类型
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
    if (isSensitiveKey(key)) {
      result[key] = "[REDACTED]";
    } else if (CONTENT_DIGEST_KEYS.has(key) && typeof value === "string") {
      result[key] = toRedactedDigest(value);
    } else if ((key === "command" || key === "input") && typeof value === "string") {
      result[key] = sanitizeCommand(value);
    } else if (typeof value === "object" && value !== null) {
      result[key] = sanitizeParams(value, visited);
    } else {
      result[key] = value;
    }
  }

  return result;
}
