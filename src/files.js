import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import yauzl from 'yauzl';
import { getFormat } from './catalog.js';

/** 利用者に理由を示してアップロードを拒否するためのエラー（FR-02, 受け入れ基準）。 */
export class UploadRejected extends Error {
  constructor(message, { status = 400 } = {}) {
    super(message);
    this.name = 'UploadRejected';
    this.status = status;
  }
}

// EICAR テストシグネチャ。検査が働いていることの確認用に業界標準で使われる無害な文字列。
const EICAR = Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*');

const DANGEROUS_EXTENSIONS = new Set([
  'exe', 'dll', 'com', 'scr', 'pif', 'cpl', 'msi', 'msp', 'sys', 'drv',
  'bat', 'cmd', 'ps1', 'psm1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta',
  'jar', 'apk', 'app', 'dmg', 'pkg', 'deb', 'rpm', 'sh', 'bash', 'command',
  'lnk', 'url', 'reg', 'inf', 'scf', 'iso', 'img', 'vhd', 'vhdx',
  'docm', 'xlsm', 'pptm', 'html', 'htm', 'svg', 'php', 'py', 'pyc', 'pl', 'rb',
]);

const MODEL_EXTENSIONS_IN_ARCHIVE = new Set([
  'glb', 'gltf', 'vrm', 'obj', 'stl', 'ply', 'fbx', 'dae', '3ds', 'blend', 'usd', 'usda', 'usdc', 'usdz',
  'abc', 'x3d', 'wrl', '3mf', 'max', 'ma', 'mb', 'c4d', 'lwo', 'pmx', 'pmd', 'vox',
]);

const ZIP_MAX_ENTRIES = 2000;
const ZIP_MAX_RATIO = 20; // 展開後サイズ / 上限 の比率で zip bomb を防ぐ

export function extensionOf(name) {
  return path.extname(name ?? '').slice(1).toLowerCase();
}

/** 実行ファイルやスクリプトの先頭バイトか。 */
function looksExecutable(head) {
  if (head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a) return 'Windows 実行ファイル (PE)';
  if (head.length >= 4 && head.readUInt32BE(0) === 0x7f454c46) return 'Linux 実行ファイル (ELF)';
  if (head.length >= 4) {
    const magic = head.readUInt32BE(0);
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(magic)) return 'macOS 実行ファイル (Mach-O)';
  }
  if (head.length >= 2 && head[0] === 0x23 && head[1] === 0x21) return 'スクリプト (#!)';
  return null;
}

/** チャンク境界をまたいでも EICAR を検出できるストリーム検査器。 */
function createSignatureScanner() {
  let tail = Buffer.alloc(0);
  let found = false;
  return {
    push(chunk) {
      if (found) return;
      const buf = Buffer.concat([tail, chunk]);
      if (buf.includes(EICAR)) found = true;
      tail = buf.subarray(Math.max(0, buf.length - EICAR.length));
    },
    get found() {
      return found;
    },
  };
}

async function readHead(filePath, length) {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function scanFileForSignatures(filePath) {
  const scanner = createSignatureScanner();
  for await (const chunk of fs.createReadStream(filePath)) scanner.push(chunk);
  return scanner.found;
}

function validateGlb(head, size) {
  if (head.length < 12 || head.toString('latin1', 0, 4) !== 'glTF') {
    throw new UploadRejected('GLB/VRM ファイルの形式が正しくありません（ヘッダーが glTF ではありません）。');
  }
  const version = head.readUInt32LE(4);
  const declared = head.readUInt32LE(8);
  if (version !== 2) throw new UploadRejected(`glTF バージョン ${version} には対応していません。glTF 2.0 で書き出してください。`);
  if (declared !== size) throw new UploadRejected('GLB ファイルが壊れているか、途中で切れています。');
}

async function validateGltf(filePath) {
  let json;
  try {
    json = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
  } catch {
    throw new UploadRejected('glTF ファイルを JSON として読み込めませんでした。');
  }
  if (!json || typeof json !== 'object' || !json.asset || String(json.asset.version) !== '2.0') {
    throw new UploadRejected('glTF 2.0 形式のファイルではありません。');
  }
  const refs = [...(json.buffers ?? []), ...(json.images ?? [])];
  const external = refs.some((r) => r && typeof r.uri === 'string' && !r.uri.startsWith('data:'));
  if (external) {
    throw new UploadRejected(
      '外部ファイル（.bin やテクスチャ）を参照する glTF は単体では投稿できません。GLB に変換するか、ZIP にまとめて投稿してください。',
    );
  }
}

function isMostlyText(head) {
  if (head.includes(0)) return false;
  let control = 0;
  for (const b of head) if (b < 0x09 || (b > 0x0d && b < 0x20)) control++;
  return control < head.length * 0.01;
}

function validateObj(head) {
  const text = head.toString('utf8');
  if (!isMostlyText(head) || !/^\s*(v|vt|vn|f|o|g|mtllib|usemtl|s)\s/m.test(text)) {
    throw new UploadRejected('OBJ ファイルの形式が正しくありません（頂点や面の定義が見つかりません）。');
  }
}

function validateStl(head, size) {
  if (head.length >= 84) {
    const count = head.readUInt32LE(80);
    if (84 + count * 50 === size) return; // バイナリ STL
  }
  const text = head.toString('latin1');
  if (isMostlyText(head) && /^\s*solid/i.test(text) && /facet/i.test(text)) return; // ASCII STL
  throw new UploadRejected('STL ファイルの形式が正しくありません。');
}

function validatePly(head) {
  if (!/^ply\r?\n/.test(head.toString('latin1', 0, 5))) {
    throw new UploadRejected('PLY ファイルの形式が正しくありません（先頭が "ply" ではありません）。');
  }
}

function validateFbx(head) {
  const latin = head.toString('latin1');
  if (latin.startsWith('Kaydara FBX Binary')) return;
  if (isMostlyText(head) && latin.includes('FBXHeaderExtension')) return;
  throw new UploadRejected('FBX ファイルの形式が正しくありません。');
}

function openZip(filePath) {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true, autoClose: true, strictFileNames: false }, (err, zip) => {
      if (err) reject(new UploadRejected('ZIP ファイルを開けませんでした。壊れている可能性があります。'));
      else resolve(zip);
    });
  });
}

async function validateZip(filePath, maxModelBytes) {
  const zip = await openZip(filePath);
  const limit = maxModelBytes * ZIP_MAX_RATIO;
  let entries = 0;
  let total = 0;
  let hasModel = false;

  await new Promise((resolve, reject) => {
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      try {
        zip.close();
      } catch {
        // 既に閉じている
      }
      reject(err);
    };
    zip.on('error', (err) => {
      if (/relative path|absolute path|invalid characters/i.test(err?.message ?? '')) {
        return fail(new UploadRejected('ZIP 内に不正なパスが含まれています（"../" や絶対パスは使えません）。'));
      }
      fail(new UploadRejected('ZIP ファイルの読み込み中にエラーが発生しました。壊れている可能性があります。'));
    });
    zip.on('end', resolve);
    zip.on('entry', (entry) => {
      entries++;
      const name = entry.fileName;
      if (entries > ZIP_MAX_ENTRIES) return fail(new UploadRejected(`ZIP 内のファイル数が多すぎます（上限 ${ZIP_MAX_ENTRIES} 件）。`));
      if (name.includes('..') || name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.includes('\\')) {
        return fail(new UploadRejected(`ZIP 内に不正なパスが含まれています: ${name}`));
      }
      if (name.endsWith('/')) return zip.readEntry();
      if ((entry.generalPurposeBitFlag & 0x1) !== 0) {
        return fail(new UploadRejected('パスワード付き（暗号化）ZIP は内容を検査できないため投稿できません。'));
      }
      const ext = extensionOf(name);
      if (DANGEROUS_EXTENSIONS.has(ext)) {
        return fail(new UploadRejected(`ZIP 内に実行ファイル・スクリプトが含まれています: ${name}`));
      }
      if (MODEL_EXTENSIONS_IN_ARCHIVE.has(ext)) hasModel = true;
      if (ext === 'zip' || ext === '7z' || ext === 'rar') {
        return fail(new UploadRejected(`ZIP の中に別のアーカイブを入れることはできません: ${name}`));
      }

      zip.openReadStream(entry, (err, stream) => {
        if (err) return fail(new UploadRejected(`ZIP 内のファイルを読み込めませんでした: ${name}`));
        const scanner = createSignatureScanner();
        let first = true;
        stream.on('data', (chunk) => {
          total += chunk.length;
          if (total > limit) {
            stream.destroy();
            return fail(new UploadRejected('ZIP の展開後サイズが大きすぎます。'));
          }
          if (first) {
            first = false;
            const kind = looksExecutable(chunk);
            if (kind) {
              stream.destroy();
              return fail(new UploadRejected(`ZIP 内に ${kind} が含まれています: ${name}`));
            }
          }
          scanner.push(chunk);
        });
        stream.on('error', () => fail(new UploadRejected(`ZIP 内のファイルが壊れています: ${name}`)));
        stream.on('end', () => {
          if (failed) return;
          if (scanner.found) return fail(new UploadRejected(`ウイルス検査で問題が検出されました（${name}）。`));
          zip.readEntry();
        });
      });
    });
    zip.readEntry();
  });

  if (!hasModel) {
    throw new UploadRejected('ZIP 内に 3D モデルファイル（.glb .obj .fbx .blend など）が見つかりませんでした。');
  }
}

/** clamd の INSTREAM コマンドでファイルを検査する。 */
export function scanWithClamd(filePath, { host, port, timeoutMs = 60_000 }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let response = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      fn(value);
    };
    // 応答は "stream: OK\0" か "stream: <名前> FOUND\0"。終わりの \0 が届いた時点で判定する
    const judge = () => {
      const text = response.replace(/\0/g, '').trim();
      if (/OK$/.test(text)) finish(resolve, { clean: true, detail: text });
      else if (/FOUND$/.test(text)) finish(resolve, { clean: false, detail: text });
      else finish(reject, new Error(`clamd unexpected response: ${text || '(empty)'}`));
    };
    socket.setTimeout(timeoutMs, () => finish(reject, new Error('clamd timeout')));
    socket.on('error', (err) => finish(reject, err));
    socket.on('data', (d) => {
      response += d.toString();
      if (response.includes('\0')) judge();
    });
    socket.on('end', judge);
    socket.on('connect', async () => {
      socket.write('zINSTREAM\0');
      try {
        for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 64 * 1024 })) {
          const len = Buffer.alloc(4);
          len.writeUInt32BE(chunk.length);
          // 送り先が詰まっているときは待つ（大きなファイルでメモリを使いすぎない）
          if (!socket.write(Buffer.concat([len, chunk]))) await new Promise((r) => socket.once('drain', r));
        }
        // 長さ 0 のかたまりが「送り終わり」の合図。接続は閉じずに応答を待つ
        // （先に閉じると、clamd が応答を返さずに切ってしまう）
        socket.write(Buffer.alloc(4));
      } catch (err) {
        finish(reject, err);
      }
    });
  });
}

/**
 * 投稿されたモデルファイルを検証する。問題があれば UploadRejected を投げる。
 * NFR-01: アップロードファイルは実行せず、形式・サイズ・内容を検証する。
 * FR-05: ダウンロード対象ファイルはウイルス・実行ファイルの混入を検査する。
 */
export async function validateModelFile(filePath, originalName, config) {
  const ext = extensionOf(originalName);
  const format = getFormat(ext);
  if (!format) {
    throw new UploadRejected(`.${ext || '(拡張子なし)'} 形式には対応していません。対応形式: glb, gltf, vrm, obj, stl, ply, fbx, zip`);
  }
  const { size } = await fs.promises.stat(filePath);
  if (size === 0) throw new UploadRejected('ファイルが空です。');
  if (size > config.maxModelBytes) {
    throw new UploadRejected(`ファイルサイズが上限（${formatBytes(config.maxModelBytes)}）を超えています。`, { status: 413 });
  }

  const head = await readHead(filePath, 1024 * 1024);
  const exec = looksExecutable(head);
  if (exec && ext !== 'zip') throw new UploadRejected(`${exec} はアップロードできません。`);

  switch (ext) {
    case 'glb':
    case 'vrm':
      validateGlb(head, size);
      break;
    case 'gltf':
      await validateGltf(filePath);
      break;
    case 'obj':
      validateObj(head);
      break;
    case 'stl':
      validateStl(head, size);
      break;
    case 'ply':
      validatePly(head);
      break;
    case 'fbx':
      validateFbx(head);
      break;
    case 'zip':
      if (head.readUInt32LE(0) !== 0x04034b50) throw new UploadRejected('ZIP ファイルの形式が正しくありません。');
      await validateZip(filePath, config.maxModelBytes);
      break;
    default:
      break;
  }

  if (await scanFileForSignatures(filePath)) {
    throw new UploadRejected('ウイルス検査で問題が検出されたため、このファイルは投稿できません。');
  }

  if (config.clamdHost) {
    let result;
    try {
      result = await scanWithClamd(filePath, { host: config.clamdHost, port: config.clamdPort });
    } catch {
      throw new UploadRejected('ウイルス検査サービスに接続できませんでした。時間をおいて再度お試しください。', { status: 503 });
    }
    if (!result.clean) throw new UploadRejected('ウイルス検査で問題が検出されたため、このファイルは投稿できません。');
  }

  return { format: ext, size };
}

/** サムネイル画像を検証し、保存用の拡張子を返す。 */
export async function validateThumbnail(filePath, config) {
  const { size } = await fs.promises.stat(filePath);
  if (size === 0) throw new UploadRejected('サムネイル画像が空です。');
  if (size > config.maxThumbnailBytes) {
    throw new UploadRejected(`サムネイル画像は ${formatBytes(config.maxThumbnailBytes)} 以下にしてください。`, { status: 413 });
  }
  const head = await readHead(filePath, 16);
  if (head.length >= 8 && head.readUInt32BE(0) === 0x89504e47) return 'png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpg';
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  throw new UploadRejected('サムネイルは PNG・JPEG・WebP 形式の画像にしてください。');
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

export async function removeQuietly(filePath) {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch {
    // 既に無い場合は無視
  }
}
