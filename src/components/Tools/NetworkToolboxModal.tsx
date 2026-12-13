import React, { useEffect, useMemo, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  Activity,
  FolderOpen,
  Globe,
  Play,
  Radar,
  Radio,
  Wrench,
  X,
} from "lucide-react";
import { api } from "../../lib/ipc";
import { useAppStore } from "../../store/useAppStore";
import type { IpGeoResult, PortScanResult, TcpingSample } from "../../types";

const PORT_PRESETS: { label: string; ports: string }[] = [
  { label: "常用运维", ports: "21,22,23,53,80,443,3306,3389,5432,6379,8080,8443,27017" },
  { label: "Web / 代理", ports: "80,443,3000,5000,8000,8080,8443,8888,9000" },
  { label: "数据库 / 中间件", ports: "1433,1521,3306,5432,5672,6379,9090,9200,27017" },
];

function parsePortsSpec(spec: string): number[] {
  const out = new Set<number>();
  for (const part of spec.split(/[,;\s]+/)) {
    const t = part.trim();
    if (!t) continue;
    if (t.includes("-")) {
      const [a, b] = t.split("-").map((n) => parseInt(n, 10));
      if (!Number.isNaN(a) && !Number.isNaN(b) && a >= 1 && b <= 65535 && a <= b) {
        const end = Math.min(b, a + 255); // safety cap per range
        for (let p = a; p <= end; p++) out.add(p);
      }
    } else {
      const p = parseInt(t, 10);
      if (!Number.isNaN(p) && p >= 1 && p <= 65535) out.add(p);
    }
  }
  return Array.from(out).sort((a, b) => a - b);
}

export const NetworkToolboxModal: React.FC = () => {
  const open = useAppStore((s) => s.netToolboxOpen);
  const setOpen = useAppStore((s) => s.setNetToolboxOpen);
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const sessions = useAppStore((s) => s.sessions);
  const preferences = useAppStore((s) => s.preferences);
  const updatePreferences = useAppStore((s) => s.updatePreferences);
  const showToast = useAppStore((s) => s.showToast);

  const [tool, setTool] = useState<"tcping" | "ping" | "scan" | "geo">("tcping");
  const [host, setHost] = useState("");
  const [port, setPort] = useState(22);
  const [count, setCount] = useState(6);

  // TCPing state
  const [tcpingRunning, setTcpingRunning] = useState(false);
  const [tcpingSamples, setTcpingSamples] = useState<TcpingSample[]>([]);

  // Ping state
  const [pingRunning, setPingRunning] = useState(false);
  const [pingOutput, setPingOutput] = useState("");

  // Port scan state
  const [portsText, setPortsText] = useState(PORT_PRESETS[0].ports);
  const [scanRunning, setScanRunning] = useState(false);
  const [scanResults, setScanResults] = useState<PortScanResult[]>([]);

  // DNS & Geo state
  const [geoRunning, setGeoRunning] = useState(false);
  const [geoResult, setGeoResult] = useState<IpGeoResult | null>(null);

  // Auto pre-fill host from active SSH session when opening
  useEffect(() => {
    if (!open) return;
    if (host.trim()) return;
    const active = tabs.find((t) => t.id === activeTabId);
    if (active?.protocol === "ssh" && active.sessionConfigId) {
      const cfg = sessions.find((s) => s.id === active.sessionConfigId);
      if (cfg) {
        setHost(cfg.host);
        setPort(cfg.port || 22);
      }
    }
  }, [open, activeTabId, tabs, sessions, host]);

  const tcpingStats = useMemo(() => {
    if (tcpingSamples.length === 0) return null;
    const ok = tcpingSamples.filter((s) => s.reachable && s.rtt_ms !== null);
    const loss = ((tcpingSamples.length - ok.length) / tcpingSamples.length) * 100;
    if (ok.length === 0) return { min: 0, avg: 0, max: 0, loss, okCount: 0 };
    const rtts = ok.map((s) => s.rtt_ms as number);
    return {
      min: Math.min(...rtts),
      avg: rtts.reduce((a, b) => a + b, 0) / rtts.length,
      max: Math.max(...rtts),
      loss,
      okCount: ok.length,
    };
  }, [tcpingSamples]);

  if (!open) return null;

  const runTcping = async () => {
    if (!host.trim() || tcpingRunning) return;
    setTcpingRunning(true);
    setTcpingSamples([]);
    try {
      await api.netTcping(host.trim(), Number(port) || 22, count, 3000, (sample) => {
        setTcpingSamples((prev) => [...prev, sample]);
      });
    } catch (err) {
      showToast("error", `TCPing 失败: ${String(err)}`);
    } finally {
      setTcpingRunning(false);
    }
  };

  const runPing = async () => {
    if (!host.trim() || pingRunning) return;
    setPingRunning(true);
    setPingOutput("");
    try {
      await api.netPing(host.trim(), Math.min(10, Math.max(1, count)), (line) => {
        setPingOutput((prev) => prev + line);
      });
    } catch (err) {
      const msg =
        typeof err === "object" && err && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      setPingOutput((prev) => `${prev}\n错误: ${msg}`);
    } finally {
      setPingRunning(false);
    }
  };

  const runScan = async () => {
    if (!host.trim() || scanRunning) return;
    const ports = parsePortsSpec(portsText);
    if (ports.length === 0) {
      showToast("error", "请输入至少一个有效端口（如 22,80,443 或 8000-8010）");
      return;
    }
    setScanRunning(true);
    setScanResults([]);
    try {
      const res = await api.netScanPorts(host.trim(), ports, 1200);
      setScanResults(res);
    } catch (err) {
      const msg =
        typeof err === "object" && err && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      showToast("error", `扫描失败: ${msg}`);
    } finally {
      setScanRunning(false);
    }
  };

  const runGeo = async () => {
    if (!host.trim() || geoRunning) return;
    setGeoRunning(true);
    try {
      const res = await api.netLookupGeo(host.trim());
      setGeoResult(res);
    } catch (err) {
      const msg =
        typeof err === "object" && err && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      showToast("error", `查询失败: ${msg}`);
    } finally {
      setGeoRunning(false);
    }
  };

  const pickIpDbFile = async (slot: "cn" | "global") => {
    const picked = await openDialog({
      multiple: false,
      directory: false,
      filters: [
        { name: "离线 IP 数据库 (.dat / .xdb / .mmdb)", extensions: ["dat", "xdb", "mmdb"] },
      ],
      title:
        slot === "cn"
          ? "选择国内离线 IP 数据库 (qqwry.dat / ipdata.dat / ip2region.xdb)"
          : "选择国外/全球离线 IP 数据库 (GeoLite2-City.mmdb / dbip-city-lite.mmdb)",
    });
    if (picked && !Array.isArray(picked)) {
      if (slot === "cn") {
        await updatePreferences({ ipdata_path: picked });
        showToast("success", "已更新国内离线 IP 库路径");
      } else {
        await updatePreferences({ ipdata_global_path: picked });
        showToast("success", "已更新国外/全球离线 IP 库路径");
      }
    }
  };

  const inputCls =
    "bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100 outline-none focus:border-sky-500";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/65 backdrop-blur-xs p-4">
      <div className="w-full max-w-3xl max-h-[85vh] rounded-xl bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-700/80 shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2">
              <Wrench className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                网络诊断工具箱
              </h3>
            </div>
            <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-900 rounded-lg p-0.5 border border-slate-200 dark:border-slate-800 text-xs">
              {(
                [
                  { id: "tcping", label: "TCPing", icon: Activity },
                  { id: "ping", label: "ICMP Ping", icon: Radio },
                  { id: "scan", label: "端口扫描", icon: Radar },
                  { id: "geo", label: "DNS / IP 归属地", icon: Globe },
                ] as const
              ).map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    onClick={() => setTool(item.id)}
                    className={`px-2.5 py-1 rounded-md flex items-center gap-1.5 transition-colors ${
                      tool === item.id
                        ? "bg-white dark:bg-slate-800 text-sky-600 dark:text-sky-300 font-medium shadow-xs"
                        : "text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200"
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <button
            onClick={() => setOpen(false)}
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {/* Common Target Row */}
          <div className="flex items-center gap-2">
            <input
              value={host}
              onChange={(e) => setHost(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  if (tool === "tcping") void runTcping();
                  else if (tool === "ping") void runPing();
                  else if (tool === "scan") void runScan();
                  else void runGeo();
                }
              }}
              placeholder="输入目标 IP 或域名（如 1.1.1.1 / github.com）"
              className={`${inputCls} flex-1`}
            />

            {tool === "tcping" && (
              <>
                <input
                  type="number"
                  value={port}
                  onChange={(e) => setPort(Number(e.target.value))}
                  className={`${inputCls} w-20`}
                  placeholder="端口"
                  title="目标端口"
                />
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={count}
                  onChange={(e) => setCount(Number(e.target.value))}
                  className={`${inputCls} w-16`}
                  title="探测次数"
                />
                <button
                  disabled={tcpingRunning || !host.trim()}
                  onClick={() => void runTcping()}
                  className="px-3.5 py-1.5 rounded-md bg-sky-600 hover:bg-sky-500 text-white font-medium flex items-center gap-1.5 disabled:opacity-40 shrink-0"
                >
                  <Play className="w-3.5 h-3.5" />
                  {tcpingRunning ? "探测中..." : "开始 TCPing"}
                </button>
              </>
            )}

            {tool === "ping" && (
              <>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={count}
                  onChange={(e) => setCount(Number(e.target.value))}
                  className={`${inputCls} w-16`}
                  title="Ping 次数"
                />
                <button
                  disabled={pingRunning || !host.trim()}
                  onClick={() => void runPing()}
                  className="px-3.5 py-1.5 rounded-md bg-sky-600 hover:bg-sky-500 text-white font-medium flex items-center gap-1.5 disabled:opacity-40 shrink-0"
                >
                  <Play className="w-3.5 h-3.5" />
                  {pingRunning ? "执行中..." : "开始 Ping"}
                </button>
              </>
            )}

            {tool === "scan" && (
              <button
                disabled={scanRunning || !host.trim()}
                onClick={() => void runScan()}
                className="px-3.5 py-1.5 rounded-md bg-sky-600 hover:bg-sky-500 text-white font-medium flex items-center gap-1.5 disabled:opacity-40 shrink-0"
              >
                <Radar className="w-3.5 h-3.5" />
                {scanRunning ? "扫描中..." : "开始扫描"}
              </button>
            )}

            {tool === "geo" && (
              <button
                disabled={geoRunning || !host.trim()}
                onClick={() => void runGeo()}
                className="px-3.5 py-1.5 rounded-md bg-sky-600 hover:bg-sky-500 text-white font-medium flex items-center gap-1.5 disabled:opacity-40 shrink-0"
              >
                <Globe className="w-3.5 h-3.5" />
                {geoRunning ? "查询中..." : "查询归属地"}
              </button>
            )}
          </div>

          {/* TCPing View */}
          {tool === "tcping" && (
            <div className="space-y-3">
              {tcpingStats && (
                <div className="grid grid-cols-4 gap-2 font-mono">
                  <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    <div className="text-[10px] text-slate-500">最小延迟</div>
                    <div className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                      {tcpingStats.okCount > 0 ? `${tcpingStats.min.toFixed(1)} ms` : "-"}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    <div className="text-[10px] text-slate-500">平均延迟</div>
                    <div className="text-sm font-semibold text-sky-600 dark:text-sky-400">
                      {tcpingStats.okCount > 0 ? `${tcpingStats.avg.toFixed(1)} ms` : "-"}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    <div className="text-[10px] text-slate-500">最大延迟</div>
                    <div className="text-sm font-semibold text-amber-600 dark:text-amber-400">
                      {tcpingStats.okCount > 0 ? `${tcpingStats.max.toFixed(1)} ms` : "-"}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    <div className="text-[10px] text-slate-500">丢包率</div>
                    <div
                      className={`text-sm font-semibold ${
                        tcpingStats.loss > 0
                          ? "text-rose-600 dark:text-rose-400"
                          : "text-emerald-600 dark:text-emerald-400"
                      }`}
                    >
                      {tcpingStats.loss.toFixed(0)}%
                    </div>
                  </div>
                </div>
              )}

              <div className="rounded-lg border border-slate-200 dark:border-slate-800 overflow-hidden">
                <table className="w-full font-mono text-[11px]">
                  <thead className="bg-slate-50 dark:bg-slate-900 text-slate-500 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-1.5 px-3 text-left">#</th>
                      <th className="py-1.5 px-3 text-left">目标地址</th>
                      <th className="py-1.5 px-3 text-left">状态</th>
                      <th className="py-1.5 px-3 text-right">耗时</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tcpingSamples.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="py-8 text-center text-slate-400">
                          点击「开始 TCPing」测试目标主机 TCP 端口连通性与延迟
                        </td>
                      </tr>
                    ) : (
                      tcpingSamples.map((s) => (
                        <tr
                          key={s.seq}
                          className="border-b border-slate-100 dark:border-slate-800/50 last:border-0"
                        >
                          <td className="py-1.5 px-3 text-slate-400">{s.seq}</td>
                          <td className="py-1.5 px-3 text-slate-800 dark:text-slate-200">
                            {s.resolved_ip ?? s.host}:{s.port}
                          </td>
                          <td className="py-1.5 px-3">
                            {s.reachable ? (
                              <span className="text-emerald-600 dark:text-emerald-400">连通</span>
                            ) : (
                              <span className="text-rose-600 dark:text-rose-400">
                                失败 ({s.error})
                              </span>
                            )}
                          </td>
                          <td className="py-1.5 px-3 text-right text-sky-600 dark:text-sky-300">
                            {s.rtt_ms !== null ? `${s.rtt_ms.toFixed(2)} ms` : "-"}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ICMP Ping View */}
          {tool === "ping" && (
            <pre className="p-3.5 rounded-lg bg-slate-950 text-slate-200 font-mono text-[11px] leading-relaxed min-h-[240px] max-h-[360px] overflow-auto border border-slate-800 whitespace-pre-wrap">
              {pingOutput || "输入主机地址并点击「开始 Ping」执行系统 ICMP 连通性测试..."}
            </pre>
          )}

          {/* Port Scanner View */}
          {tool === "scan" && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 dark:text-slate-400">
                    端口列表（支持逗号与范围，如 22,80,443,8000-8020）
                  </span>
                  <div className="flex items-center gap-1.5">
                    {PORT_PRESETS.map((p) => (
                      <button
                        key={p.label}
                        onClick={() => setPortsText(p.ports)}
                        className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-[11px] text-slate-700 dark:text-slate-300"
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
                <input
                  value={portsText}
                  onChange={(e) => setPortsText(e.target.value)}
                  className={`${inputCls} w-full`}
                />
              </div>

              {scanResults.length > 0 && (
                <div className="grid grid-cols-3 gap-2">
                  {scanResults.map((r) => (
                    <div
                      key={r.port}
                      className={`p-2 rounded-lg border font-mono text-[11px] flex items-center justify-between ${
                        r.open
                          ? "bg-emerald-500/10 border-emerald-500/35 text-emerald-700 dark:text-emerald-300"
                          : "bg-slate-50 dark:bg-slate-900/50 border-slate-200 dark:border-slate-800 text-slate-400"
                      }`}
                    >
                      <div>
                        <span className="font-semibold">{r.port}</span>
                        <span className="ml-1.5 text-[10px] opacity-80">{r.service}</span>
                      </div>
                      <span>
                        {r.open && r.rtt_ms !== null ? `${r.rtt_ms.toFixed(0)}ms` : "关闭"}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* DNS & Offline Dual IP Geolocation View */}
          {tool === "geo" && (
            <div className="space-y-3">
              {/* Dual Database Configuration Cards */}
              <div className="grid grid-cols-1 gap-2">
                <div className="flex items-center justify-between gap-2 p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 text-[11px]">
                  <div className="min-w-0 flex items-center gap-2">
                    <span className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-700 dark:text-sky-300 font-semibold shrink-0">
                      国内库
                    </span>
                    <span
                      className="truncate text-slate-700 dark:text-slate-300 font-mono"
                      title={preferences.ipdata_path ?? ""}
                    >
                      {preferences.ipdata_path ||
                        geoResult?.cn_result?.db_path ||
                        "未指定（推荐 qqwry.dat / ip2region.xdb）"}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {preferences.ipdata_path && (
                      <button
                        onClick={() => void updatePreferences({ ipdata_path: null })}
                        className="px-2 py-1 rounded text-slate-400 hover:text-rose-500 hover:bg-rose-500/10"
                        title="清除配置"
                      >
                        清除
                      </button>
                    )}
                    <button
                      onClick={() => void pickIpDbFile("cn")}
                      className="px-2.5 py-1 rounded bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 flex items-center gap-1"
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                      选择文件
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 text-[11px]">
                  <div className="min-w-0 flex items-center gap-2">
                    <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-semibold shrink-0">
                      全球库
                    </span>
                    <span
                      className="truncate text-slate-700 dark:text-slate-300 font-mono"
                      title={preferences.ipdata_global_path ?? ""}
                    >
                      {preferences.ipdata_global_path ||
                        geoResult?.global_result?.db_path ||
                        "未指定（推荐 GeoLite2-City.mmdb / DB-IP .mmdb，支持 IPv6）"}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {preferences.ipdata_global_path && (
                      <button
                        onClick={() => void updatePreferences({ ipdata_global_path: null })}
                        className="px-2 py-1 rounded text-slate-400 hover:text-rose-500 hover:bg-rose-500/10"
                        title="清除配置"
                      >
                        清除
                      </button>
                    )}
                    <button
                      onClick={() => void pickIpDbFile("global")}
                      className="px-2.5 py-1 rounded bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 flex items-center gap-1"
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                      选择文件
                    </button>
                  </div>
                </div>
              </div>

              {geoResult && (
                <div className="space-y-2.5">
                  {/* Merged Primary Result */}
                  <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 space-y-2.5 font-mono text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-sans font-semibold text-slate-500">
                        智能优选归属地
                      </span>
                      {geoResult.primary_source !== "none" && (
                        <span
                          className={`text-[10px] font-sans px-2 py-0.5 rounded font-medium ${
                            geoResult.primary_source === "cn"
                              ? "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                              : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                          }`}
                        >
                          {geoResult.primary_source === "cn" ? "优先采用国内库" : "优先采用全球库"}
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <div className="text-[10px] text-slate-500">解析主 IP</div>
                        <div className="text-sm font-semibold text-sky-600 dark:text-sky-400">
                          {geoResult.ip}
                        </div>
                      </div>
                      <div>
                        <div className="text-[10px] text-slate-500">归属地 / 运营商 / ASN</div>
                        <div className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                          {geoResult.location} {geoResult.isp}{" "}
                          {geoResult.asn ? (
                            <span className="text-xs text-indigo-500 dark:text-indigo-400">
                              ({geoResult.asn})
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>

                    {geoResult.resolved_ips.length > 0 && (
                      <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
                        <div className="text-[10px] text-slate-500 mb-1">
                          全部 DNS 解析记录 ({geoResult.resolved_ips.length})
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {geoResult.resolved_ips.map((ip) => (
                            <span
                              key={ip}
                              className="px-2 py-0.5 rounded bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-[11px] text-slate-700 dark:text-slate-300"
                            >
                              {ip}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Side-by-side Dual DB Breakdown */}
                  <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                    <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-sky-700 dark:text-sky-300">
                          国内库结果
                        </span>
                        {geoResult.cn_result && (
                          <span className="uppercase font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-slate-500">
                            {geoResult.cn_result.format}
                          </span>
                        )}
                      </div>
                      {!geoResult.cn_result ? (
                        <div className="text-slate-400">未配置国内离线库</div>
                      ) : geoResult.cn_result.error ? (
                        <div className="text-rose-500 dark:text-rose-400">
                          {geoResult.cn_result.error}
                        </div>
                      ) : (
                        <div className="font-mono text-slate-800 dark:text-slate-200">
                          {geoResult.cn_result.location}{" "}
                          <span className="text-slate-500">{geoResult.cn_result.isp}</span>
                        </div>
                      )}
                    </div>

                    <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                          全球库结果
                        </span>
                        {geoResult.global_result && (
                          <span className="uppercase font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-slate-500">
                            {geoResult.global_result.format}
                          </span>
                        )}
                      </div>
                      {!geoResult.global_result ? (
                        <div className="text-slate-400">未配置国外/全球离线库</div>
                      ) : geoResult.global_result.error ? (
                        <div className="text-rose-500 dark:text-rose-400">
                          {geoResult.global_result.error}
                        </div>
                      ) : (
                        <div className="font-mono text-slate-800 dark:text-slate-200">
                          {geoResult.global_result.location}{" "}
                          <span className="text-slate-500">{geoResult.global_result.isp}</span>{" "}
                          {geoResult.global_result.asn && (
                            <span className="text-indigo-500 dark:text-indigo-400">
                              ({geoResult.global_result.asn})
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
