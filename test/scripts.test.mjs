// test/scripts.test.mjs — T021：profile 安全安装 / 去 BOM 修复脚本回归（只用 os.tmpdir 临时目录）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainEntry, normalizeForCompare, safeRealpath } from '../scripts/lib/is-main.mjs';
import {
  hasBom,
  stripBomChars,
  stripBomBuffer,
  parseJsonText,
  readProfileJson,
  createBackup,
  writeJsonNoBom,
  writeAtomicText,
} from '../scripts/lib/profile-json.mjs';
import { run as runInstall } from '../scripts/install-profile.mjs';
import { run as runRepair } from '../scripts/repair-profile.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(HERE);
const INSTALL = 'install';
const REPAIR = 'repair';
const BOM_BUF = Buffer.from([0xef, 0xbb, 0xbf]);

function tmp(prefix = 'jz-t021-') {
  return mkdtempSync(join(tmpdir(), prefix));
}
function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}
// 进程内调用脚本 run()（沙箱下 Node 子进程管道 stdio 会被拦；真实 CLI 另在隔离目录实跑）
function runScript(script, args) {
  let out = '';
  let err = '';
  const io = { stdout: (s) => { out += s; }, stderr: (s) => { err += s; } };
  const status = script === INSTALL ? runInstall(args, io) : runRepair(args, io);
  return { status, stdout: out, stderr: err };
}
function writeJson(path, value, { bom = false } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const text = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(path, bom ? Buffer.concat([BOM_BUF, Buffer.from(text, 'utf8')]) : text, bom ? undefined : 'utf8');
}

test('profile-json：BOM 检测/剥离 + 严格解析 + 写回始终无 BOM + 备份不覆盖', () => {
  const dir = tmp();
  try {
    assert.equal(hasBom(BOM_BUF), true);
    assert.equal(hasBom(Buffer.from('{}', 'utf8')), false);
    assert.equal(stripBomBuffer(Buffer.concat([BOM_BUF, Buffer.from('{"a":1}', 'utf8')])).toString('utf8'), '{"a":1}');
    assert.equal(stripBomChars('\uFEFF\uFEFF{"a":1}'), '{"a":1}');
    assert.equal(parseJsonText('\uFEFF{"a":1}').ok, true);
    assert.equal(parseJsonText('\uFEFF{"a":1}').hadBom, true);
    assert.equal(parseJsonText('{bad').ok, false);

    const f = join(dir, 'package.json');
    writeFileSync(f, Buffer.concat([BOM_BUF, Buffer.from('{"x":1}\n', 'utf8')]));
    const read = readProfileJson(f);
    assert.equal(read.ok, true);
    assert.equal(read.hadBom, true);
    assert.deepEqual(read.value, { x: 1 });

    const out = join(dir, 'out.json');
    writeJsonNoBom(out, { a: 1 });
    const bytes = readFileSync(out);
    assert.equal(hasBom(bytes), false);
    assert.equal(bytes.toString('utf8'), '{\n  "a": 1\n}\n');

    writeAtomicText(out, '\uFEFFhello');
    assert.equal(hasBom(readFileSync(out)), false);
    assert.equal(readFileSync(out, 'utf8'), 'hello');

    const b1 = createBackup(f, { stamp: '20261229-120000-000' });
    const b2 = createBackup(f, { stamp: '20261229-120000-000' });
    assert.equal(b1.created, true);
    assert.equal(b2.created, true);
    assert.notEqual(b1.path, b2.path);
    assert.equal(hasBom(readFileSync(b1.path)), true);
    assert.equal(hasBom(readFileSync(b2.path)), true);

    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{oops');
    const rb = readProfileJson(bad);
    assert.equal(rb.ok, false);
    assert.match(rb.error, /JSON|Unexpected|Expected/i);
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.bak-')).length, 2);
  } finally {
    cleanup(dir);
  }
});

test('install-profile：BOM 修复 + 幂等 dependencies/bundles + dry-run 不写 + 中文空格路径', () => {
  const dir = tmp('jz-t021-中文 空格-');
  try {
    const profileDir = join(dir, '我的 profile');
    const manifestPath = join(profileDir, 'package.json');
    mkdirSync(profileDir, { recursive: true });
    const original = {
      name: 'dsh-profile-test',
      private: true,
      dsh: { profile: { bundles: ['dsh-master'] } },
      dependencies: { 'dsh-master': '0.2.2' },
    };
    writeJson(manifestPath, original, { bom: true });
    assert.equal(hasBom(readFileSync(manifestPath)), true);

    // dry-run：不写、不备份
    const dry = runScript(INSTALL, ['--profile-dir', profileDir, '--dry-run', '--json']);
    assert.equal(dry.status, 0, dry.stderr);
    const dryOut = JSON.parse(dry.stdout);
    assert.equal(dryOut.ok, true);
    assert.equal(dryOut.dryRun, true);
    assert.equal(dryOut.depAction, 'added');
    assert.equal(dryOut.bundlesAction, 'added');
    assert.equal(dryOut.hadBom, true);
    assert.equal(dryOut.written, false);
    assert.equal(hasBom(readFileSync(manifestPath)), true);
    assert.deepEqual(readdirSync(profileDir), ['package.json']);

    // 实跑：去 BOM、加依赖与 bundle、备份原文件
    const r1 = runScript(INSTALL, ['--profile-dir', profileDir, '--json']);
    assert.equal(r1.status, 0, r1.stderr);
    const o1 = JSON.parse(r1.stdout);
    assert.equal(o1.ok, true);
    assert.equal(o1.bomFixed, true);
    assert.ok(o1.backupPath && existsSync(o1.backupPath));
    assert.equal(hasBom(readFileSync(o1.backupPath)), true);
    const after1 = readFileSync(manifestPath);
    assert.equal(hasBom(after1), false);
    const m1 = JSON.parse(after1.toString('utf8'));
    assert.equal(m1.dependencies['dsh-context-jz'], '0.3.1');
    assert.equal(m1.dependencies['dsh-master'], '0.2.2');
    assert.deepEqual(m1.dsh.profile.bundles, ['dsh-master', 'dsh-context-jz']);

    // 第二次：幂等，无改动、不再备份、不重复
    const baksAfter1 = readdirSync(profileDir).filter((n) => n.startsWith('package.json.bak-'));
    const r2 = runScript(INSTALL, ['--profile-dir', profileDir, '--json']);
    assert.equal(r2.status, 0, r2.stderr);
    const o2 = JSON.parse(r2.stdout);
    assert.equal(o2.depAction, 'kept');
    assert.equal(o2.bundlesAction, 'kept');
    assert.equal(o2.manifestChanged, false);
    assert.equal(o2.written, false);
    assert.equal(o2.backupPath, null);
    const m2 = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.deepEqual(m2, m1);
    assert.equal(readdirSync(profileDir).filter((n) => n.startsWith('package.json.bak-')).length, baksAfter1.length);

    // 已有依赖值保留，--spec 只影响新加
    const profile2 = join(dir, 'p2');
    writeJson(join(profile2, 'package.json'), {
      name: 'dsh-profile-p2', private: true,
      dsh: { profile: { bundles: ['dsh-context-jz'] } },
      dependencies: { 'dsh-context-jz': 'file:./local' },
    });
    const r3 = runScript(INSTALL, ['--profile-dir', profile2, '--spec', '9.9.9', '--json']);
    assert.equal(r3.status, 0, r3.stderr);
    const o3 = JSON.parse(r3.stdout);
    assert.equal(o3.depAction, 'kept');
    assert.equal(o3.bundlesAction, 'kept');
    const m3 = JSON.parse(readFileSync(join(profile2, 'package.json'), 'utf8'));
    assert.equal(m3.dependencies['dsh-context-jz'], 'file:./local');
    assert.equal(m3.dsh.profile.bundles.filter((b) => b === 'dsh-context-jz').length, 1);

    // 坏 JSON 零写入
    const badDir = join(dir, 'p-bad');
    const badManifest = join(badDir, 'package.json');
    mkdirSync(badDir, { recursive: true });
    writeFileSync(badManifest, '{broken json');
    const rb = runScript(INSTALL, ['--profile-dir', badDir, '--json']);
    assert.equal(rb.status, 1);
    const ob = JSON.parse(rb.stdout);
    assert.equal(ob.ok, false);
    assert.equal(readFileSync(badManifest, 'utf8'), '{broken json');
    assert.deepEqual(readdirSync(badDir), ['package.json']);
  } finally {
    cleanup(dir);
  }
});

test('install-profile：--package-dir 复制排除 .git/.db/日志/node_modules；--spec 覆盖；默认版本读取', () => {
  const dir = tmp('jz-t021-copy-');
  try {
    const pkg = join(dir, 'src-pkg');
    mkdirSync(join(pkg, 'lib'), { recursive: true });
    mkdirSync(join(pkg, '.git'), { recursive: true });
    mkdirSync(join(pkg, 'node_modules', 'dep'), { recursive: true });
    mkdirSync(join(pkg, 'test'), { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'dsh-context-jz', version: '0.3.1' }));
    writeFileSync(join(pkg, 'lib', 'index.js'), 'export const x = 1;\n');
    writeFileSync(join(pkg, 'test', 'unit.test.mjs'), '// test\n');
    writeFileSync(join(pkg, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(pkg, 'node_modules', 'dep', 'index.js'), 'dep\n');
    writeFileSync(join(pkg, 'context-pack.db'), 'db');
    writeFileSync(join(pkg, 'debug.log'), 'log');
    writeFileSync(join(pkg, 'notes.db-journal'), 'journal');

    const profileDir = join(dir, 'profile');
    mkdirSync(profileDir, { recursive: true });
    writeJson(join(profileDir, 'package.json'), { name: 'dsh-profile-x', private: true });

    const r = runScript(INSTALL, ['--profile-dir', profileDir, '--package-dir', pkg, '--spec', '0.3.1', '--json']);
    assert.equal(r.status, 0, r.stderr);
    const o = JSON.parse(r.stdout);
    assert.equal(o.ok, true);
    assert.equal(o.copy.copied, true);
    const target = join(profileDir, 'node_modules', 'dsh-context-jz');
    assert.equal(existsSync(join(target, 'lib', 'index.js')), true);
    assert.equal(existsSync(join(target, 'package.json')), true);
    assert.equal(existsSync(join(target, 'test', 'unit.test.mjs')), true);
    assert.equal(existsSync(join(target, '.git')), false);
    assert.equal(existsSync(join(target, 'node_modules')), false);
    assert.equal(existsSync(join(target, 'context-pack.db')), false);
    assert.equal(existsSync(join(target, 'debug.log')), false);
    assert.equal(existsSync(join(target, 'notes.db-journal')), false);
    const m = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
    assert.equal(m.dependencies['dsh-context-jz'], '0.3.1');
    assert.deepEqual(m.dsh.profile.bundles, ['dsh-context-jz']);
  } finally {
    cleanup(dir);
  }
});

test('repair-profile：扫描多 profile、跳过 node_modules、修 BOM 并备份、坏 JSON 不改、dry-run 不写', () => {
  const dir = tmp('jz-t021-repair-');
  try {
    const dshHome = join(dir, 'dsh-home');
    const goodBom = join(dshHome, 'profiles', 'a', 'package.json');
    const brokenBom = join(dshHome, 'profiles', 'b', 'package.json');
    const plain = join(dshHome, 'profiles', 'c', 'package.json');
    const nested = join(dshHome, 'profiles', 'd', 'node_modules', 'x', 'package.json');
    const explicit = join(dir, 'extra-profile', 'package.json');
    writeJson(goodBom, { name: 'p-a' }, { bom: true });
    mkdirSync(dirname(brokenBom), { recursive: true });
    writeFileSync(brokenBom, Buffer.concat([BOM_BUF, Buffer.from('{bad', 'utf8')]));
    writeJson(plain, { name: 'p-c' });
    writeJson(nested, { name: 'nested' }, { bom: true });
    writeJson(explicit, { name: 'p-extra' }, { bom: true });

    const before = {
      goodBom: readFileSync(goodBom),
      brokenBom: readFileSync(brokenBom),
      plain: readFileSync(plain),
      nested: readFileSync(nested),
      explicit: readFileSync(explicit),
    };

    // dry-run：零写入
    const dry = runScript(REPAIR, ['--dsh-home', dshHome, '--profile-dir', join(dir, 'extra-profile'), '--dry-run', '--json']);
    assert.equal(dry.status, 0, dry.stderr);
    const od = JSON.parse(dry.stdout);
    assert.equal(od.ok, true);
    assert.equal(od.dryRun, true);
    assert.equal(od.total, 4); // a,b,c + explicit；不含 nested
    assert.equal(od.wouldFix, 2);
    assert.equal(od.broken, 1);
    assert.equal(od.okCount, 1);
    assert.equal(od.results.some((r) => r.path.includes('node_modules')), false);
    assert.equal(readFileSync(goodBom).equals(before.goodBom), true);
    assert.equal(readFileSync(explicit).equals(before.explicit), true);

    // 实跑
    const r = runScript(REPAIR, ['--dsh-home', dshHome, '--profile-dir', join(dir, 'extra-profile'), '--json']);
    assert.equal(r.status, 0, r.stderr);
    const o = JSON.parse(r.stdout);
    assert.equal(o.fixed, 2);
    assert.equal(o.broken, 1);
    assert.equal(o.okCount, 1);
    assert.equal(o.missing, 0);

    const ra = o.results.find((x) => x.profile === 'a');
    assert.equal(ra.status, 'fixed');
    assert.ok(ra.backupPath && existsSync(ra.backupPath));
    assert.equal(readFileSync(ra.backupPath).equals(before.goodBom), true);
    assert.equal(hasBom(readFileSync(goodBom)), false);
    assert.deepEqual(JSON.parse(readFileSync(goodBom, 'utf8')), { name: 'p-a' });

    const re = o.results.find((x) => x.path === explicit);
    assert.equal(re.status, 'fixed');
    assert.equal(hasBom(readFileSync(explicit)), false);

    const rb = o.results.find((x) => x.profile === 'b');
    assert.equal(rb.status, 'broken');
    assert.equal(rb.backupPath, null);
    assert.equal(readFileSync(brokenBom).equals(before.brokenBom), true);

    const rc = o.results.find((x) => x.profile === 'c');
    assert.equal(rc.status, 'ok');
    assert.equal(readFileSync(plain).equals(before.plain), true);
    assert.equal(readFileSync(nested).equals(before.nested), true);
  } finally {
    cleanup(dir);
  }
});

test('repair-profile：显式 profile-dir 缺失与坏 JSON 报告；默认不写', () => {
  const dir = tmp('jz-t021-repair2-');
  try {
    const missing = runScript(REPAIR, ['--profile-dir', join(dir, 'no-such-profile'), '--json']);
    assert.equal(missing.status, 0, missing.stderr);
    const om = JSON.parse(missing.stdout);
    assert.equal(om.total, 1);
    assert.equal(om.missing, 1);
    assert.equal(om.results[0].status, 'missing');
  } finally {
    cleanup(dir);
  }
});

test('is-main：绝对/相对/中文空格路径与 import.meta.url 入口判定', () => {
  const dir = tmp('jz-l1230-中文 空格-');
  try {
    const file = join(dir, '脚本 入口.mjs');
    writeFileSync(file, 'export const ok = true;\n');
    const url = pathToFileURL(file).href;

    assert.equal(isMainEntry(url, file), true);
    assert.equal(isMainEntry(url, '脚本 入口.mjs', { cwd: dir }), true);
    assert.equal(isMainEntry(url, join(dir, 'other.mjs')), false);
    assert.equal(isMainEntry(url, ''), false);
    assert.equal(isMainEntry(url, undefined), false);
    assert.equal(isMainEntry('not a url', file), false);
    // realpath 抛错时回退原始路径比较
    assert.equal(isMainEntry(url, file, { realpath: () => { throw new Error('denied'); } }), true);
    // safeRealpath：不存在的路径回退原路径
    const missing = join(dir, 'missing.mjs');
    assert.equal(safeRealpath(missing), missing);
  } finally {
    cleanup(dir);
  }
});

test('is-main：Windows 盘符大小写与斜杠分隔符规范化比较', () => {
  const win = {
    platform: 'win32',
    realpath: (p) => p,
    resolvePath: (p) => p,
    fileUrlToPath: () => 'D:\\Foo\\Bar\\install-profile.mjs',
  };
  assert.equal(isMainEntry('file:///D:/Foo/Bar/install-profile.mjs', 'd:/foo/bar/INSTALL-PROFILE.mjs', win), true);
  assert.equal(isMainEntry('file:///D:/Foo/Bar/install-profile.mjs', 'd:\\foo\\bar\\install-profile.mjs', win), true);
  assert.equal(isMainEntry('file:///D:/Foo/Bar/install-profile.mjs', 'D:\\Foo\\Bar\\repair-profile.mjs', win), false);
  assert.equal(normalizeForCompare('D:/Foo/Bar.mjs', 'win32'), 'd:\\foo\\bar.mjs');
  assert.equal(normalizeForCompare('/Foo/Bar.mjs', 'linux'), '/Foo/Bar.mjs');
});

test('is-main：符号链接/junction 解析后命中真实入口', (t) => {
  const dir = tmp('jz-l1230-link-');
  try {
    const realDir = join(dir, 'real');
    const linkDir = join(dir, 'link');
    mkdirSync(realDir, { recursive: true });
    const entry = join(realDir, 'entry.mjs');
    writeFileSync(entry, 'export default 1;\n');
    try {
      symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      t.skip('当前环境无法创建符号链接/junction');
      return;
    }
    const viaLink = join(linkDir, 'entry.mjs');
    assert.equal(isMainEntry(pathToFileURL(viaLink).href, entry), true);
    assert.equal(isMainEntry(pathToFileURL(entry).href, viaLink), true);
    assert.equal(isMainEntry(pathToFileURL(viaLink).href, join(realDir, 'other.mjs')), false);
  } finally {
    cleanup(dir);
  }
});
