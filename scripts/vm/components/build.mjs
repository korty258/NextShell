import { build } from 'esbuild';
import { compile } from '@tailwindcss/node';
import { Scanner } from '@tailwindcss/oxide';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const stylesheet = resolve('src/index.css');
const styles = await compile(await readFile(stylesheet, 'utf8'), {
  base: dirname(stylesheet),
  from: stylesheet,
  onDependency: () => {},
});
const scanner = new Scanner({
  sources: [{ base: dirname(stylesheet), pattern: '**/*.{ts,tsx}', negated: false }],
});
const appCss = styles.build(scanner.scan()).replace(/<\/style/gi, '<\\/style');
const doubles = resolve('scripts/vm/components/doubles.js');
const isolatedDependencies = {
  name: 'isolated-component-dependencies',
  setup(api) {
    api.onResolve({ filter: /^((\.\.\/)+|\.\/)store\/useAppStore$/ }, () => ({ path: doubles }));
    api.onResolve({ filter: /^@tauri-apps\/(api\/(core|window|webview)|plugin-dialog)$/ }, () => ({ path: doubles }));
  },
};

await mkdir('target/vm01/components', { recursive: true });

async function writeFixture(entry, name, title, development) {
  const bundle = await build({
    entryPoints: ['scripts/vm/components/' + entry],
    bundle: true,
    write: false,
    minify: true,
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': JSON.stringify(development ? 'development' : 'production') },
    plugins: [isolatedDependencies],
  });
  const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  await writeFile('target/vm01/components/' + name, `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'">
<title>${title}</title>
<style>
${appCss}
#report{font:16px/1.5 system-ui,sans-serif;max-width:70rem;margin:2rem auto;padding:0 1rem;color:#17213b}
#report button{font:inherit;padding:.35rem .6rem}
#report ol{list-style:decimal;padding-inline-start:2rem}
#report li{margin:.35rem 0} #report .pass{color:#176338} #report .fail{color:#a32227}
</style>
<div id="fixture"></div>
<section id="report"><h1 id="heading">${title}</h1>
<p>离线渲染并检查真实 React 组件。会话、文件与回调均为测试替身。桌面退出、SSH/SFTP 操作、数据持久化及发布包行为需要另行实测。</p>
<button id="rerun">再次运行</button><ol id="results" aria-label="断言结果"></ol></section>
<script>${script}</script></html>`, 'utf8');
}

await Promise.all([
  writeFixture('check.jsx', 'Check.html', 'NextShell 组件检查', false),
  writeFixture('integration.jsx', 'Integration.html', 'NextShell B01 前端集成检查', true),
]);
