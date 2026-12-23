/**
 * 终端输出流 64KB 恒定内存流式双端截断器与 ANSI 控制字符清洗器 (ADR-0003 / ADR-0020)
 *
 * @author Ateng
 * @since 2026-10-03
 */

import type { TruncationResult } from "../types/security.js";

/**
 * 默认单次输出上限：64KB (65536 字节)
 */
const DEFAULT_MAX_OUTPUT_BYTES = 65536;

/**
 * 头部保留字节数：8KB (8192 字节)
 */
const DEFAULT_HEAD_BYTES = 8192;

/**
 * 尾部保留字节数：56KB (57344 字节)
 */
const DEFAULT_TAIL_BYTES = 57344;

/**
 * 匹配终端 ANSI 控制序列与彩色转义码的正则表达式
 */
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

/**
 * 按合法 UTF-8 字符边界安全截取 Buffer 前缀，杜绝多字节中文/Emoji 在字节中间被截断产生 U+FFFD 乱码
 *
 * @param buf 原始 UTF-8 Buffer
 * @param maxBytes 最大允许字节数
 * @return 安全切分后的 UTF-8 字符串
 */
export function sliceUtf8Start(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0 || buf.length === 0) {
    return "";
  }
  if (buf.length <= maxBytes) {
    return buf.toString("utf-8");
  }

  let end = maxBytes;
  // 回溯找到最后一个非 continuation byte (0b10xxxxxx) 的起始字节位置
  let startOfLastChar = end - 1;
  while (startOfLastChar > 0 && (buf[startOfLastChar] & 0xc0) === 0x80) {
    startOfLastChar--;
  }

  // 根据 UTF-8 首字节确定该字符理论总长度
  const lead = buf[startOfLastChar];
  let expectedLen = 1;
  if ((lead & 0x80) === 0x00) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;

  // 若该字符在 maxBytes 处不完整，则将切点退回至其首字节之前
  if (startOfLastChar + expectedLen > end) {
    end = startOfLastChar;
  }

  return buf.subarray(0, end).toString("utf-8");
}

/**
 * 按合法 UTF-8 字符边界安全截取 Buffer 后缀，杜绝首部残留孤立 continuation bytes 产生乱码
 *
 * @param buf 原始 UTF-8 Buffer
 * @param maxBytes 最大允许字节数
 * @return 安全切分后的 UTF-8 字符串
 */
export function sliceUtf8End(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0 || buf.length === 0) {
    return "";
  }
  if (buf.length <= maxBytes) {
    return buf.toString("utf-8");
  }

  let start = buf.length - maxBytes;
  // 跳过切点处残留的 UTF-8 continuation bytes (0b10xxxxxx)
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start++;
  }

  return buf.subarray(start).toString("utf-8");
}

/**
 * 输出流控与截断配置选项
 */
export interface OutputTruncatorOptions {
  maxBytes?: number;
  headBytes?: number;
  tailBytes?: number;
}

/**
 * 恒定内存 O(maxBytes) 流式双端有界输出采集器 (ADR-0020)
 *
 * 在远程命令执行流采集阶段实时维持头部冻结区与尾部滑动窗口，绝不将超大输出全量载入内存，从根源消除 Node.js OOM 风险。
 */
export class BoundedOutputStreamCollector {
  private readonly maxBytes: number;
  private readonly headBytes: number;
  private readonly tailBytes: number;
  /** 内部额外预留冗余缓冲，确保剥离 ANSI 转义序列后仍有充足有效载荷 */
  private readonly headCaptureCap: number;
  private readonly tailCaptureCap: number;

  private totalRawBytes = 0;
  private overflowed = false;

  /** 未溢出前完整保留的数据块 */
  private fullChunks: Buffer[] = [];
  private fullBytes = 0;

  /** 溢出后的头部冻结区与尾部滑动窗口 */
  private headChunks: Buffer[] = [];
  private headCapturedBytes = 0;
  private tailChunks: Buffer[] = [];
  private tailCapturedBytes = 0;

  public constructor(options?: OutputTruncatorOptions) {
    this.maxBytes = options?.maxBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.headBytes =
      options?.headBytes ?? Math.min(DEFAULT_HEAD_BYTES, Math.floor(this.maxBytes / 8));
    this.tailBytes = options?.tailBytes ?? this.maxBytes - this.headBytes;

    // 预留 1.5 倍冗余（上限 +32KB）以容纳可能存在的 ANSI 控制符，同时严格保持常数内存上限
    const slack = Math.min(32768, Math.max(4096, Math.floor(this.maxBytes / 2)));
    this.headCaptureCap = this.headBytes + Math.floor(slack / 4);
    this.tailCaptureCap = this.tailBytes + slack;
  }

  /**
   * 实时压入流式输出分片（恒定内存上限）
   *
   * @param chunk 远程数据流分片
   */
  public push(chunk: Buffer | string): void {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf-8");
    if (buf.length === 0) {
      return;
    }

    this.totalRawBytes += buf.length;

    if (!this.overflowed) {
      const switchThreshold = this.headCaptureCap + this.tailCaptureCap;
      if (this.fullBytes + buf.length <= switchThreshold) {
        this.fullChunks.push(buf);
        this.fullBytes += buf.length;
        return;
      }

      // 首次超过缓冲阈值，原地切换为「头部冻结 + 尾部滑动窗口」模式并释放中间全部内存
      const combined = Buffer.concat([...this.fullChunks, buf]);
      this.fullChunks = [];
      this.fullBytes = 0;
      this.overflowed = true;

      const headSlice = Buffer.from(combined.subarray(0, this.headCaptureCap));
      this.headChunks = [headSlice];
      this.headCapturedBytes = headSlice.length;

      const tailStart = Math.max(0, combined.length - this.tailCaptureCap);
      const tailSlice = Buffer.from(combined.subarray(tailStart));
      this.tailChunks = [tailSlice];
      this.tailCapturedBytes = tailSlice.length;
      return;
    }

    // 溢出状态：若头部尚未填满则补充头部（极少数边界情况），始终维护尾部滑动窗口
    if (this.headCapturedBytes < this.headCaptureCap) {
      const need = this.headCaptureCap - this.headCapturedBytes;
      const piece = Buffer.from(buf.subarray(0, Math.min(need, buf.length)));
      this.headChunks.push(piece);
      this.headCapturedBytes += piece.length;
    }

    this.appendToTailWindow(buf);
  }

  /**
   * 获取截至目前采集到的原始总字节数
   */
  public getTotalBytes(): number {
    return this.totalRawBytes;
  }

  /**
   * 结束采集并输出经 ANSI 清洗、UTF-8 边界对齐及双端截断保护的最终结果
   */
  public finish(): TruncationResult {
    const truncator = new OutputTruncator({
      maxBytes: this.maxBytes,
      headBytes: this.headBytes,
      tailBytes: this.tailBytes,
    });

    if (!this.overflowed) {
      const fullText = Buffer.concat(this.fullChunks).toString("utf-8");
      const cleaned = truncator.stripAnsi(fullText);
      return truncator.truncate(cleaned);
    }

    const headClean = truncator.stripAnsi(Buffer.concat(this.headChunks).toString("utf-8"));
    const tailClean = truncator.stripAnsi(Buffer.concat(this.tailChunks).toString("utf-8"));

    const headText = sliceUtf8Start(Buffer.from(headClean, "utf-8"), this.headBytes);
    const tailText = sliceUtf8End(Buffer.from(tailClean, "utf-8"), this.tailBytes);

    const limitKb = Math.round(this.maxBytes / 1024);
    const headKb = Math.round(this.headBytes / 1024);
    const tailKb = Math.round(this.tailBytes / 1024);
    const warningNotice = `\n\n[... ⚠️ MCP 安全警告：输出超出 ${limitKb}KB 限制，已自动保留头部 ${headKb}KB 与尾部 ${tailKb}KB（原始总计 ${this.totalRawBytes} 字节）。如需查看完整大日志，请使用 sftp_download 工具下载到本地，或使用 grep/tail 命令过滤 ...]\n\n`;

    const combinedText = `${headText}${warningNotice}${tailText}`;
    const retainedBytes = Buffer.byteLength(combinedText, "utf-8");

    return {
      text: combinedText,
      isTruncated: true,
      originalBytes: this.totalRawBytes,
      retainedBytes,
    };
  }

  /**
   * 维持尾部滑动窗口严格不超过 tailCaptureCap
   */
  private appendToTailWindow(buf: Buffer): void {
    if (buf.length >= this.tailCaptureCap) {
      const kept = Buffer.from(buf.subarray(buf.length - this.tailCaptureCap));
      this.tailChunks = [kept];
      this.tailCapturedBytes = kept.length;
      return;
    }

    this.tailChunks.push(buf);
    this.tailCapturedBytes += buf.length;

    while (this.tailCapturedBytes > this.tailCaptureCap && this.tailChunks.length > 1) {
      const excess = this.tailCapturedBytes - this.tailCaptureCap;
      const oldest = this.tailChunks[0];
      if (oldest.length <= excess) {
        this.tailChunks.shift();
        this.tailCapturedBytes -= oldest.length;
      } else {
        this.tailChunks[0] = oldest.subarray(excess);
        this.tailCapturedBytes -= excess;
        break;
      }
    }
  }
}

/**
 * 输出截断与净化处理器
 */
export class OutputTruncator {
  private maxBytes: number;
  private headBytes: number;
  private tailBytes: number;

  public constructor(options?: OutputTruncatorOptions) {
    this.maxBytes = options?.maxBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.headBytes = options?.headBytes ?? Math.min(DEFAULT_HEAD_BYTES, Math.floor(this.maxBytes / 8));
    this.tailBytes = options?.tailBytes ?? this.maxBytes - this.headBytes;
  }

  /**
   * 创建与当前配置对齐的恒定内存流式采集器实例
   */
  public createStreamCollector(): BoundedOutputStreamCollector {
    return new BoundedOutputStreamCollector({
      maxBytes: this.maxBytes,
      headBytes: this.headBytes,
      tailBytes: this.tailBytes,
    });
  }

  /**
   * 剥离文本中包含的 ANSI 彩色转义码与光标控制字符
   *
   * @param text 包含 ANSI 转义序列的原生终端输出
   * @return 净化后的纯文本
   */
  public stripAnsi(text: string): string {
    if (!text) {
      return "";
    }
    return text.replace(ANSI_REGEX, "");
  }

  /**
   * 对输出文本执行 64KB 阈值双端智能截断（严格对齐 UTF-8 字符边界）
   *
   * @param text 待处理的原始文本（建议已剥离 ANSI）
   * @param overrideMaxBytes 可选覆盖的截断阈值大小
   * @return 包含截断后文本与元数据的结果对象
   */
  public truncate(text: string, overrideMaxBytes?: number): TruncationResult {
    if (!text) {
      return {
        text: "",
        isTruncated: false,
        originalBytes: 0,
        retainedBytes: 0,
      };
    }

    const limit = overrideMaxBytes ?? this.maxBytes;
    const buf = Buffer.from(text, "utf-8");
    const originalBytes = buf.length;

    // 1. 若未超出限制，原样返回
    if (originalBytes <= limit) {
      return {
        text,
        isTruncated: false,
        originalBytes,
        retainedBytes: originalBytes,
      };
    }

    // 2. 超出阈值，按 UTF-8 字符边界安全切割头尾
    const effectiveHead =
      overrideMaxBytes !== undefined
        ? Math.min(this.headBytes, Math.floor(limit / 8))
        : this.headBytes;
    const effectiveTail = limit - effectiveHead;

    const headSlice = sliceUtf8Start(buf, effectiveHead);
    const tailSlice = sliceUtf8End(buf, effectiveTail);

    const limitKb = Math.round(limit / 1024);
    const headKb = Math.round(effectiveHead / 1024);
    const tailKb = Math.round(effectiveTail / 1024);
    const warningNotice = `\n\n[... ⚠️ MCP 安全警告：输出超出 ${limitKb}KB 限制，已自动保留头部 ${headKb}KB 与尾部 ${tailKb}KB（原始总计 ${originalBytes} 字节）。如需查看完整大日志，请使用 sftp_download 工具下载到本地，或使用 grep/tail 命令过滤 ...]\n\n`;

    const combinedText = `${headSlice}${warningNotice}${tailSlice}`;
    const retainedBytes = Buffer.byteLength(combinedText, "utf-8");

    return {
      text: combinedText,
      isTruncated: true,
      originalBytes,
      retainedBytes,
    };
  }

  /**
   * 组合处理：先剥离 ANSI 控制字符，后实施截断保护
   *
   * @param rawText 原始终端输出文本
   * @return 净化且截断后的安全输出
   */
  public process(rawText: string): TruncationResult {
    const cleaned = this.stripAnsi(rawText);
    return this.truncate(cleaned);
  }
}
