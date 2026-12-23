/**
 * SFTPService 文件系统服务单元测试
 *
 * @author Ateng
 * @since 2026-10-03
 */

import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import zlib from "node:zlib";
import tar from "tar-stream";
import { describe, expect, it, vi } from "vitest";
import { ConnectionPool } from "../connection/manager.js";
import { SFTPService } from "./sftp-service.js";

/**
 * 模拟的 SFTP 文件属性
 */
function createMockAttrs(isDirectory = false, size = 1024) {
  return {
    size,
    mtime: 1700000000,
    atime: 1700000000,
    mode: isDirectory ? 16877 : 33188, // 0755 or 0644
    isDirectory: () => isDirectory,
    isFile: () => !isDirectory,
    isSymbolicLink: () => false,
  };
}

/**
 * 模拟的 SFTP 实例
 */
class MockSFTPWrapper extends EventEmitter {
  public files = new Map<string, string>();

  public stat = vi.fn((remotePath: string, cb: Function) => {
    if (remotePath === "/etc/hosts") {
      cb(null, createMockAttrs(false, 100));
    } else if (remotePath === "/huge.log") {
      cb(null, createMockAttrs(false, 1024 * 1024)); // 1MB
    } else if (remotePath === "/var/log") {
      cb(null, createMockAttrs(true, 4096));
    } else {
      const err = new Error("No such file or directory");
      (err as any).code = 2; // SSH_FX_NO_SUCH_FILE
      cb(err);
    }
  });

  public readFile = vi.fn((remotePath: string, cb: Function) => {
    if (remotePath === "/etc/hosts") {
      cb(null, Buffer.from("127.0.0.1 localhost\n"));
    } else {
      cb(new Error("File not found"));
    }
  });

  public writeFile = vi.fn((remotePath: string, content: string | Buffer, cb: Function) => {
    this.files.set(remotePath, content.toString());
    cb(null);
  });

  public readdir = vi.fn((remotePath: string, cb: Function) => {
    if (remotePath === "/var/log") {
      cb(null, [
        { filename: "syslog", attrs: createMockAttrs(false, 5000) },
        { filename: "nginx", attrs: createMockAttrs(true, 4096) },
      ]);
    } else {
      cb(new Error("Directory not found"));
    }
  });

  public mkdir = vi.fn((_remotePath: string, cb: Function) => {
    cb(null);
  });

  public unlink = vi.fn((_remotePath: string, cb: Function) => {
    cb(null);
  });

  public rmdir = vi.fn((_remotePath: string, cb: Function) => {
    cb(null);
  });

  public fastPut = vi.fn((_local: string, _remote: string, cb: Function) => {
    cb(null);
  });

  public fastGet = vi.fn((_remote: string, _local: string, cb: Function) => {
    cb(null);
  });
}

class MockSFTPClient extends EventEmitter {
  public mockSftp = new MockSFTPWrapper();
  public connect = vi.fn(() => {
    setTimeout(() => this.emit("ready"), 5);
    return this;
  });
  public end = vi.fn(() => this.emit("close"));
  public sftp = vi.fn((cb: Function) => {
    cb(null, this.mockSftp);
  });
  public exec = vi.fn((_cmd: string, cb: Function) => {
    const stream = new PassThrough() as any;
    stream.stderr = new PassThrough();
    cb(null, stream);
    return stream;
  });
}

describe("SFTPService POSIX 远程文件系统服务", () => {
  it("应当能够成功读取远程文本文件内容", async () => {
    const mockClient = new MockSFTPClient();
    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const service = new SFTPService({ connectionPool: pool });
    const result = await service.readFile({ remotePath: "/etc/hosts" });

    expect(result.content).toContain("127.0.0.1 localhost");
    expect(result.bytesRead).toBe(100);
  });

  it("当读取超过最大字节数限制的大文件时，应当主动阻断并抛出友好建议", async () => {
    const mockClient = new MockSFTPClient();
    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const service = new SFTPService({ connectionPool: pool });
    await expect(
      service.readFile({
        remotePath: "/huge.log",
        maxBytes: 524288, // 512KB
      })
    ).rejects.toThrow("超出最大读取限制");
  });

  it("应当能够成功写入并覆盖远程文本文件", async () => {
    const mockClient = new MockSFTPClient();
    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const service = new SFTPService({ connectionPool: pool });
    const writeResult = await service.writeFile({
      remotePath: "/etc/nginx/nginx.conf",
      content: "worker_processes auto;",
    });

    expect(writeResult.success).toBe(true);
    expect(mockClient.mockSftp.files.get("/etc/nginx/nginx.conf")).toBe("worker_processes auto;");
  });

  it("应当能够列出远程目录并返回格式化的 POSIX 元数据列表", async () => {
    const mockClient = new MockSFTPClient();
    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const service = new SFTPService({ connectionPool: pool });
    const listResult = await service.listDir({ remotePath: "/var/log" });

    expect(listResult.path).toBe("/var/log");
    expect(listResult.items).toHaveLength(2);
    expect(listResult.items[0].name).toBe("syslog");
    expect(listResult.items[0].isFile).toBe(true);
    expect(listResult.items[1].name).toBe("nginx");
    expect(listResult.items[1].isDirectory).toBe(true);
  });

  it("应当能够获取特定文件的 POSIX 属性", async () => {
    const mockClient = new MockSFTPClient();
    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const service = new SFTPService({ connectionPool: pool });
    const statResult = await service.stat({ remotePath: "/etc/hosts" });

    expect(statResult.stat.name).toBe("hosts");
    expect(statResult.stat.size).toBe(100);
  });

  it("应当能够创建目录及删除文件", async () => {
    const mockClient = new MockSFTPClient();
    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const service = new SFTPService({ connectionPool: pool });
    const mkdirResult = await service.mkdir({ remotePath: "/data/logs", recursive: true });
    expect(mkdirResult.created).toBe(true);

    const removeResult = await service.remove({ remotePath: "/etc/hosts" });
    expect(removeResult.removed).toBe(true);
  });

  it("应当能够成功上传本地文件到远程路径", async () => {
    const mockClient = new MockSFTPClient();
    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const service = new SFTPService({ connectionPool: pool });
    const localFile = path.resolve(process.cwd(), "package.json");
    const uploadResult = await service.upload({
      localPath: localFile,
      remotePath: "/tmp/package.json",
    });

    expect(uploadResult.success).toBe(true);
    expect(mockClient.mockSftp.fastPut).toHaveBeenCalled();
  });

  it("应当能够成功从远程路径下载文件到本地", async () => {
    const mockClient = new MockSFTPClient();
    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const service = new SFTPService({ connectionPool: pool });
    const localDest = path.resolve(process.cwd(), "dist/test-download.tmp");
    const downloadResult = await service.download({
      remotePath: "/etc/hosts",
      localPath: localDest,
    });

    expect(downloadResult.success).toBe(true);
    expect(mockClient.mockSftp.fastGet).toHaveBeenCalled();
  });

  it("应当能够成功执行差异补丁替换", async () => {
    const mockClient = new MockSFTPClient();
    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const service = new SFTPService({ connectionPool: pool });
    const patchResult = await service.patchFile({
      remotePath: "/etc/hosts",
      targetContent: "127.0.0.1 localhost",
      replacementContent: "127.0.0.1 localhost.localdomain",
    });

    expect(patchResult.success).toBe(true);
    expect(patchResult.matchesReplaced).toBe(1);
    expect(mockClient.mockSftp.writeFile).toHaveBeenCalled();
    expect(mockClient.mockSftp.files.get("/etc/hosts")).toContain("127.0.0.1 localhost.localdomain\n");
  });

  it("当差异补丁目标文本未找到时应抛出语义异常", async () => {
    const mockClient = new MockSFTPClient();
    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const service = new SFTPService({ connectionPool: pool });
    await expect(
      service.patchFile({
        remotePath: "/etc/hosts",
        targetContent: "non-existent-line",
        replacementContent: "new-line",
      })
    ).rejects.toThrow("待替换的目标文本块未在远程文件");
  });

  it("差异补丁替换内容包含 $ 特殊字符时，不应被正则引擎误展开", async () => {
    const mockClient = new MockSFTPClient();
    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const service = new SFTPService({ connectionPool: pool });
    const patchResult = await service.patchFile({
      remotePath: "/etc/hosts",
      targetContent: "127.0.0.1 localhost",
      replacementContent: 'export PATH="$PATH:/usr/local/bin" && echo $1',
    });

    expect(patchResult.success).toBe(true);
    const content = mockClient.mockSftp.files.get("/etc/hosts");
    expect(content).toContain('export PATH="$PATH:/usr/local/bin" && echo $1');
  });

  it("应当支持通过流式 Tar 打包上传本地目录", async () => {
    const mockClient = new MockSFTPClient();
    const mockStream = new PassThrough() as any;
    mockStream.stderr = new PassThrough();
    mockClient.exec = vi.fn((_cmd: string, cb: Function) => {
      cb(null, mockStream);
      mockStream.on("finish", () => {
        mockStream.emit("close", 0);
      });
      return mockStream;
    });

    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    // 创建本地临时测试目录及文件
    const tmpDir = path.join(os.tmpdir(), `mcp_upload_test_${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "file1.txt"), "hello upload 1");
    fs.writeFileSync(path.join(tmpDir, "file2.txt"), "hello upload 2");

    try {
      const service = new SFTPService({ connectionPool: pool });
      const result = await service.uploadDir({
        localPath: tmpDir,
        remotePath: "/remote/test/upload",
      });

      expect(result.success).toBe(true);
      expect(result.totalFiles).toBe(2);
      expect(result.remotePath).toBe("/remote/test/upload");
      expect(mockClient.exec).toHaveBeenCalled();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("应当支持通过流式 Tar 打包并在本地解压下载远程目录", async () => {
    const mockClient = new MockSFTPClient();
    const mockStream = new PassThrough() as any;
    mockStream.stderr = new PassThrough();
    mockClient.exec = vi.fn((_cmd: string, cb: Function) => {
      cb(null, mockStream);
      // 模拟远程端输出 tar.gz 流
      const pack = tar.pack();
      pack.entry({ name: "downloaded.txt", mode: 0o644 }, "Hello from remote tar stream!");
      pack.finalize();
      const gzip = zlib.createGzip();
      pack.pipe(gzip).pipe(mockStream);
      gzip.on("end", () => {
        mockStream.emit("close", 0);
      });
      return mockStream;
    });

    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const localDestDir = path.join(os.tmpdir(), `mcp_download_test_${Date.now()}`);
    fs.mkdirSync(localDestDir, { recursive: true });

    try {
      const service = new SFTPService({ connectionPool: pool });
      const result = await service.downloadDir({
        remotePath: "/remote/data",
        localPath: localDestDir,
      });

      expect(result.success).toBe(true);
      expect(result.remotePath).toBe("/remote/data");
      expect(result.localPath).toBe(localDestDir);

      const targetFile = path.join(localDestDir, "downloaded.txt");
      expect(fs.existsSync(targetFile)).toBe(true);
      expect(fs.readFileSync(targetFile, "utf-8")).toBe("Hello from remote tar stream!");
    } finally {
      fs.rmSync(localDestDir, { recursive: true, force: true });
    }
  });

  it("uploadDir 应当支持 excludePatterns 过滤规则并忽略匹配的文件与目录", async () => {
    const mockClient = new MockSFTPClient();
    const mockStream = new PassThrough() as any;
    mockStream.stderr = new PassThrough();
    mockClient.exec = vi.fn((_cmd: string, cb: Function) => {
      cb(null, mockStream);
      mockStream.on("finish", () => {
        mockStream.emit("close", 0);
      });
      return mockStream;
    });

    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const tmpDir = path.join(os.tmpdir(), `mcp_upload_filter_${Date.now()}`);
    fs.mkdirSync(path.join(tmpDir, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "node_modules/pkg.json"), "{}");
    fs.writeFileSync(path.join(tmpDir, "app.ts"), "console.log('app');");
    fs.writeFileSync(path.join(tmpDir, "debug.log"), "debug output");

    try {
      const service = new SFTPService({ connectionPool: pool });
      const result = await service.uploadDir({
        localPath: tmpDir,
        remotePath: "/remote/project",
        excludePatterns: ["node_modules", "*.log"],
      });

      expect(result.success).toBe(true);
      // 只有 app.ts 被包含在上传清单中，node_modules 和 debug.log 被排除
      expect(result.totalFiles).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("downloadDir 应当将 excludePatterns 转换为 remote tar 的 --exclude 参数", async () => {
    let executedRemoteCmd = "";
    const mockClient = new MockSFTPClient();
    const mockStream = new PassThrough() as any;
    mockStream.stderr = new PassThrough();
    mockClient.exec = vi.fn((cmd: string, cb: Function) => {
      executedRemoteCmd = cmd;
      cb(null, mockStream);
      const pack = tar.pack();
      pack.finalize();
      const gzip = zlib.createGzip();
      pack.pipe(gzip).pipe(mockStream);
      gzip.on("end", () => {
        mockStream.emit("close", 0);
      });
      return mockStream;
    });

    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const localDestDir = path.join(os.tmpdir(), `mcp_download_filter_${Date.now()}`);
    fs.mkdirSync(localDestDir, { recursive: true });

    try {
      const service = new SFTPService({ connectionPool: pool });
      await service.downloadDir({
        remotePath: "/remote/repo",
        localPath: localDestDir,
        excludePatterns: ["node_modules", "*.tmp"],
      });

      expect(executedRemoteCmd).toContain("--exclude='node_modules'");
      expect(executedRemoteCmd).toContain("--exclude='*.tmp'");
    } finally {
      fs.rmSync(localDestDir, { recursive: true, force: true });
    }
  });

  it("uploadDir 应当默认排除 .git 目录并正确匹配 **/.git/** 等前后缀 glob 规则", async () => {
    const mockClient = new MockSFTPClient();
    const mockStream = new PassThrough() as any;
    mockStream.stderr = new PassThrough();
    mockClient.exec = vi.fn((_cmd: string, cb: Function) => {
      cb(null, mockStream);
      mockStream.on("finish", () => {
        mockStream.emit("close", 0);
      });
      return mockStream;
    });

    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const tmpDir = path.join(os.tmpdir(), `mcp_upload_git_${Date.now()}`);
    fs.mkdirSync(path.join(tmpDir, ".git/objects"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".git/HEAD"), "ref: refs/heads/main");
    fs.writeFileSync(path.join(tmpDir, ".git/objects/abc"), "blob");
    fs.writeFileSync(path.join(tmpDir, "dist/bundle.js"), "console.log(1)");
    fs.writeFileSync(path.join(tmpDir, "index.ts"), "export const ok = true;");

    try {
      const service = new SFTPService({ connectionPool: pool });
      const defaultRes = await service.uploadDir({
        localPath: tmpDir,
        remotePath: "/remote/project",
        excludePatterns: ["**/dist/**"],
      });
      // 默认 excludeGit: true 且 **/dist/** 生效，仅 index.ts 被上传
      expect(defaultRes.totalFiles).toBe(1);

      // 重新准备 mockStream 测试 excludeGit: false 但显式传 **/.git/**
      const mockStream2 = new PassThrough() as any;
      mockStream2.stderr = new PassThrough();
      mockClient.exec = vi.fn((_cmd: string, cb: Function) => {
        cb(null, mockStream2);
        mockStream2.on("finish", () => {
          mockStream2.emit("close", 0);
        });
        return mockStream2;
      });

      const globRes = await service.uploadDir({
        localPath: tmpDir,
        remotePath: "/remote/project",
        excludeGit: false,
        excludePatterns: ["**/.git/**"],
      });
      // **/.git/** 应正确匹配顶层 .git 目录
      expect(globRes.totalFiles).toBe(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("uploadDir 在 compress 为 false 时应当发送未压缩 tar 流并使用 tar -xf -", async () => {
    let executedCmd = "";
    const receivedEntries: string[] = [];
    const mockClient = new MockSFTPClient();
    const mockStream = new PassThrough() as any;
    mockStream.stderr = new PassThrough();
    mockClient.exec = vi.fn((cmd: string, cb: Function) => {
      executedCmd = cmd;
      cb(null, mockStream);
      const extract = tar.extract();
      extract.on("entry", (header, stream, next) => {
        receivedEntries.push(header.name);
        stream.resume();
        stream.on("end", next);
      });
      extract.on("finish", () => {
        mockStream.emit("close", 0);
      });
      mockStream.pipe(extract);
      return mockStream;
    });

    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const tmpDir = path.join(os.tmpdir(), `mcp_upload_raw_${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "raw.txt"), "raw tar content");

    try {
      const service = new SFTPService({ connectionPool: pool });
      const result = await service.uploadDir({
        localPath: tmpDir,
        remotePath: "/remote/raw",
        compress: false,
      });

      expect(result.success).toBe(true);
      expect(executedCmd).toContain("tar -xf - -C '/remote/raw'");
      expect(receivedEntries).toContain("raw.txt");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("uploadDir 在 Windows 平台应当为 *.sh、Shebang 脚本及 executablePatterns 补偿 0o755 权限", async () => {
    const entryModes = new Map<string, number>();
    const mockClient = new MockSFTPClient();
    const mockStream = new PassThrough() as any;
    mockStream.stderr = new PassThrough();
    mockClient.exec = vi.fn((_cmd: string, cb: Function) => {
      cb(null, mockStream);
      const extract = tar.extract();
      extract.on("entry", (header, stream, next) => {
        entryModes.set(header.name, (header.mode ?? 0) & 0o777);
        stream.resume();
        stream.on("end", next);
      });
      extract.on("finish", () => {
        mockStream.emit("close", 0);
      });
      mockStream.pipe(zlib.createGunzip()).pipe(extract);
      return mockStream;
    });

    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const tmpDir = path.join(os.tmpdir(), `mcp_upload_win_mode_${Date.now()}`);
    fs.mkdirSync(path.join(tmpDir, "bin"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "deploy.sh"), "echo deploy");
    fs.writeFileSync(path.join(tmpDir, "bin/run"), "#!/usr/bin/env bash\necho run");
    fs.writeFileSync(path.join(tmpDir, "bin/custom-cli"), "binary-like");
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# docs");

    try {
      const service = new SFTPService({ connectionPool: pool });
      await service.uploadDir(
        {
          localPath: tmpDir,
          remotePath: "/remote/app",
          executablePatterns: ["bin/custom-cli"],
        },
        { platform: "win32" }
      );

      expect(entryModes.get("bin")).toBe(0o755);
      expect(entryModes.get("deploy.sh")).toBe(0o755);
      expect(entryModes.get("bin/run")).toBe(0o755);
      expect(entryModes.get("bin/custom-cli")).toBe(0o755);
      expect(entryModes.get("README.md")).toBe(0o644);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("uploadDir 应当在流式传输过程中触发 onProgress 进度回调", async () => {
    const mockClient = new MockSFTPClient();
    const mockStream = new PassThrough() as any;
    mockStream.stderr = new PassThrough();
    mockClient.exec = vi.fn((_cmd: string, cb: Function) => {
      cb(null, mockStream);
      mockStream.resume();
      mockStream.on("finish", () => {
        mockStream.emit("close", 0);
      });
      return mockStream;
    });

    const pool = new ConnectionPool({
      clientFactory: () => mockClient as any,
    });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const tmpDir = path.join(os.tmpdir(), `mcp_upload_progress_${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "aaa");
    fs.writeFileSync(path.join(tmpDir, "b.txt"), "bbb");

    const progressEvents: Array<{ progress: number; message?: string }> = [];

    try {
      const service = new SFTPService({ connectionPool: pool });
      await service.uploadDir(
        {
          localPath: tmpDir,
          remotePath: "/remote/progress",
        },
        {
          onProgress: (info) => {
            progressEvents.push(info);
          },
        }
      );

      expect(progressEvents.length).toBeGreaterThan(0);
      expect(progressEvents[progressEvents.length - 1].progress).toBe(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("readFile 应当支持大文件流式 startLine/endLine 区间读取与 tailLines 尾部反向读取", async () => {
    const mockClient = new MockSFTPClient();
    // 构造 1000 行大文本 (> 60KB，用小 maxBytes 测试突破整文件限制但仍限制单次返回)
    const lines = Array.from({ length: 1000 }, (_, i) => `line-${i + 1}: log-payload-${"x".repeat(60)}`);
    const fullBuf = Buffer.from(lines.join("\n") + "\n", "utf-8");

    mockClient.mockSftp.stat = vi.fn((_p: string, cb: Function) => {
      cb(null, createMockAttrs(false, fullBuf.length));
    });
    (mockClient.mockSftp as any).createReadStream = vi.fn(
      (_p: string, opts?: { start?: number; end?: number }) => {
        const pt = new PassThrough();
        const slice =
          opts?.start !== undefined
            ? fullBuf.subarray(opts.start, opts.end !== undefined ? opts.end + 1 : undefined)
            : fullBuf;
        setImmediate(() => {
          pt.end(slice);
        });
        return pt;
      }
    );

    const pool = new ConnectionPool({ clientFactory: () => mockClient as any });
    await pool.connect({ host: "127.0.0.1", username: "root" });
    const service = new SFTPService({ connectionPool: pool });

    // 未指定行区间时超过 maxBytes(4096) 必须拒绝
    await expect(service.readFile({ remotePath: "/big.log", maxBytes: 4096 })).rejects.toThrow(
      /超出最大读取限制/
    );

    // tailLines=3 突破整文件限制精准取最后 3 行
    const tailRes = await service.readFile({
      remotePath: "/big.log",
      tailLines: 3,
      maxBytes: 4096,
    });
    expect(tailRes.content).toContain("line-998:");
    expect(tailRes.content).toContain("line-1000:");
    expect(tailRes.content).not.toContain("line-997:");

    // startLine=10, endLine=12 流式按行区间精准读取
    const rangeRes = await service.readFile({
      remotePath: "/big.log",
      startLine: 10,
      endLine: 12,
      maxBytes: 4096,
    });
    expect(rangeRes.content.split("\n")).toHaveLength(3);
    expect(rangeRes.content).toContain("line-10:");
    expect(rangeRes.content).toContain("line-12:");
  });

  it("patchFile 应当支持多块原子 edits[] 与 dryRun Diff 预览且不写盘", async () => {
    const mockClient = new MockSFTPClient();
    mockClient.mockSftp.readFile = vi.fn((_p: string, cb: Function) => {
      cb(null, Buffer.from("host=127.0.0.1\nport=8000\nmode=dev\n"));
    });
    mockClient.mockSftp.stat = vi.fn((_p: string, cb: Function) => {
      cb(null, createMockAttrs(false, 40));
    });

    const pool = new ConnectionPool({ clientFactory: () => mockClient as any });
    await pool.connect({ host: "127.0.0.1", username: "root" });
    const service = new SFTPService({ connectionPool: pool });

    // dryRun 预演
    const dryRes = await service.patchFile({
      remotePath: "/app/.env",
      dryRun: true,
      edits: [
        { targetContent: "port=8000", replacementContent: "port=9000", allowMultiple: false },
        { targetContent: "mode=dev", replacementContent: "mode=prod", allowMultiple: false },
      ],
    });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.matchesReplaced).toBe(2);
    expect(dryRes.diffPreview).toContain("- port=8000");
    expect(dryRes.diffPreview).toContain("+ mode=prod");
    expect(mockClient.mockSftp.writeFile).not.toHaveBeenCalled();

    // 真实原子多块写盘
    const applyRes = await service.patchFile({
      remotePath: "/app/.env",
      edits: [
        { targetContent: "port=8000", replacementContent: "port=9000", allowMultiple: false },
        { targetContent: "mode=dev", replacementContent: "mode=prod", allowMultiple: false },
      ],
    });
    expect(applyRes.matchesReplaced).toBe(2);
    expect(mockClient.mockSftp.files.get("/app/.env")).toBe("host=127.0.0.1\nport=9000\nmode=prod\n");
  });

  it("downloadDir 应当拦截恶意 Tar Slip (../ 越界写) 并阻断宿主机路径逃逸", async () => {
    const mockClient = new MockSFTPClient();
    mockClient.exec = vi.fn((_cmd: string, cb: Function) => {
      const stream = new PassThrough() as any;
      stream.stderr = new PassThrough();
      cb(null, stream);

      const pack = tar.pack();
      const gzip = zlib.createGzip();
      pack.pipe(gzip).pipe(stream);
      pack.entry({ name: "../../evil_tar_slip.txt" }, "pwned");
      pack.finalize();
      return stream;
    });

    const pool = new ConnectionPool({ clientFactory: () => mockClient as any });
    await pool.connect({ host: "127.0.0.1", username: "root" });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-tarslip-"));
    const targetSub = path.join(tmpDir, "safe");

    try {
      const service = new SFTPService({ connectionPool: pool });
      await expect(
        service.downloadDir({
          remotePath: "/remote/dir",
          localPath: targetSub,
          useGitignore: false,
        })
      ).rejects.toThrow(/Tar Slip/);
      expect(fs.existsSync(path.join(tmpDir, "evil_tar_slip.txt"))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("remove 应当阻断关键系统路径删除，且递归删除遇软链接只 unlink 绝不跟随目标目录", async () => {
    const mockClient = new MockSFTPClient();
    (mockClient.mockSftp as any).lstat = vi.fn((p: string, cb: Function) => {
      if (p === "/tmp/work") {
        cb(null, createMockAttrs(true, 4096));
      } else if (p === "/tmp/work/link_to_etc") {
        cb(null, {
          ...createMockAttrs(true, 10),
          isSymbolicLink: () => true,
          isDirectory: () => false,
        });
      } else {
        cb(new Error("not found"));
      }
    });
    mockClient.mockSftp.readdir = vi.fn((p: string, cb: Function) => {
      if (p === "/tmp/work") {
        cb(null, [{ filename: "link_to_etc", attrs: createMockAttrs(false, 10) }]);
      } else {
        cb(new Error("should never readdir symlink target"));
      }
    });

    const pool = new ConnectionPool({ clientFactory: () => mockClient as any });
    await pool.connect({ host: "127.0.0.1", username: "root" });
    const service = new SFTPService({ connectionPool: pool });

    await expect(service.remove({ remotePath: "/", recursive: true })).rejects.toThrow(/受保护的系统关键路径/);
    await expect(service.remove({ remotePath: "/etc/nginx", recursive: true })).rejects.toThrow(/核心系统/);

    await service.remove({ remotePath: "/tmp/work", recursive: true });
    expect(mockClient.mockSftp.unlink).toHaveBeenCalledWith("/tmp/work/link_to_etc", expect.any(Function));
    expect(mockClient.mockSftp.rmdir).toHaveBeenCalledWith("/tmp/work", expect.any(Function));
  });

  it("网络模式下未配置 Local Path Sandbox 时应 Fail-Closed 禁止本地 upload/download", async () => {
    const mockClient = new MockSFTPClient();
    const pool = new ConnectionPool({ clientFactory: () => mockClient as any });
    await pool.connect({ host: "127.0.0.1", username: "root" });

    const service = new SFTPService({
      connectionPool: pool,
      localPathSandbox: { isNetworkTransport: true },
    });

    await expect(
      service.upload({ localPath: path.resolve("package.json"), remotePath: "/tmp/a" })
    ).rejects.toThrow(/MCP_SSH_LOCAL_ROOTS/);
    await expect(
      service.download({ remotePath: "/etc/hosts", localPath: path.resolve("dist/x.tmp") })
    ).rejects.toThrow(/MCP_SSH_LOCAL_ROOTS/);
  });
});



