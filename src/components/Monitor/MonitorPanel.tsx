import React from "react";
import {
  Activity,
  Cpu,
  HardDrive,
  MemoryStick,
  Network,
  Pause,
  Play,
  Server,
  X,
} from "lucide-react";
import { formatBytes, formatUptime } from "../../lib/ipc";
import { useAppStore, type MetricsPoint } from "../../store/useAppStore";

const Sparkline: React.FC<{
  data: number[];
  max?: number;
  stroke: string;
  fill: string;
  height?: number;
}> = ({ data, max, stroke, fill, height = 44 }) => {
  const width = 260;
  const pts = data.length > 0 ? data : [0];
  const peak = Math.max(max ?? Math.max(...pts, 1), 1);
  const step = pts.length > 1 ? width / (pts.length - 1) : width;

  const coords = pts.map((v, i) => {
    const x = i * step;
    const y = height - Math.min(1, Math.max(0, v / peak)) * (height - 4) - 2;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const linePath = `M ${coords.join(" L ")}`;
  const areaPath = `${linePath} L ${width},${height} L 0,${height} Z`;

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-11 overflow-visible">
      <path d={areaPath} fill={fill} />
      <path d={linePath} fill="none" stroke={stroke} strokeWidth="1.75" strokeLinejoin="round" />
    </svg>
  );
};

export const MonitorPanel: React.FC = () => {
  const metrics = useAppStore((s) => s.currentMetrics);
  const history = useAppStore((s) => s.metricsHistory);
  const paused = useAppStore((s) => s.monitorPaused);
  const setMonitorPaused = useAppStore((s) => s.setMonitorPaused);
  const setMonitorOpen = useAppStore((s) => s.setMonitorOpen);

  const memPct =
    metrics && metrics.mem_total_bytes > 0
      ? (metrics.mem_used_bytes / metrics.mem_total_bytes) * 100
      : 0;
  const swapPct =
    metrics && metrics.swap_total_bytes > 0
      ? (metrics.swap_used_bytes / metrics.swap_total_bytes) * 100
      : 0;

  const cpuSeries = history.map((h: MetricsPoint) => h.cpu);
  const rxSeries = history.map((h: MetricsPoint) => h.netRx);
  const txSeries = history.map((h: MetricsPoint) => h.netTx);
  const netPeak = Math.max(...rxSeries, ...txSeries, 1024);

  return (
    <aside className="w-80 shrink-0 h-full bg-white dark:bg-[#0f141e] border-l border-slate-200 dark:border-slate-800/90 flex flex-col overflow-hidden">
      {/* Header */}
      <div className="h-10 px-3 border-b border-slate-200 dark:border-slate-800/90 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Activity className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <span className="text-xs font-semibold tracking-wide text-slate-800 dark:text-slate-200 truncate">
            实时监控
          </span>
          {metrics && (
            <span
              className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                metrics.source === "ssh"
                  ? "bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30"
                  : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30"
              }`}
            >
              {metrics.source === "ssh" ? "SSH 远端" : "本机"}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={() => setMonitorPaused(!paused)}
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
            title={paused ? "继续刷新" : "暂停刷新"}
          >
            {paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
          </button>
          <button
            onClick={() => setMonitorOpen(false)}
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
            title="收起监控面板"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {!metrics ? (
        <div className="flex-1 flex flex-col items-center justify-center text-slate-500 gap-2 p-4 text-center">
          <div className="w-5 h-5 rounded-full border-2 border-slate-300 dark:border-slate-600 border-t-sky-500 dark:border-t-sky-400 animate-spin" />
          <div className="text-xs">正在采集主机实时状态...</div>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto p-3 space-y-3 text-xs">
          {/* Host Overview Card */}
          <div className="rounded-lg bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800/80 p-2.5 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100 truncate">
                <Server className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 shrink-0" />
                <span className="truncate">{metrics.hostname || "Unknown"}</span>
              </div>
              <span className="text-[11px] text-slate-500 dark:text-slate-400 shrink-0">
                Up {formatUptime(metrics.uptime_secs)}
              </span>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              {metrics.os_info} {metrics.kernel ? `· ${metrics.kernel}` : ""}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
              Load: {metrics.load_avg.map((v) => v.toFixed(2)).join(" / ")}
            </div>
          </div>

          {/* CPU Card */}
          <div className="rounded-lg bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800/80 p-2.5 space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300 font-medium">
                <Cpu className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                <span>CPU ({metrics.cpu_cores_percent.length || 1} 核)</span>
              </div>
              <span className="font-mono font-semibold text-sky-600 dark:text-sky-300">
                {metrics.cpu_total_percent.toFixed(1)}%
              </span>
            </div>
            <Sparkline
              data={cpuSeries}
              max={100}
              stroke="#0ea5e9"
              fill="rgba(14, 165, 233, 0.14)"
            />
            {metrics.cpu_cores_percent.length > 0 && (
              <div className="grid grid-cols-4 gap-1 pt-0.5">
                {metrics.cpu_cores_percent.slice(0, 16).map((c, idx) => (
                  <div
                    key={idx}
                    className="bg-white dark:bg-slate-950/70 border border-slate-200/70 dark:border-transparent rounded px-1.5 py-0.5"
                  >
                    <div className="flex justify-between text-[10px] text-slate-500 dark:text-slate-400 font-mono">
                      <span>C{idx}</span>
                      <span>{c.toFixed(0)}%</span>
                    </div>
                    <div className="h-1 bg-slate-200 dark:bg-slate-800 rounded overflow-hidden mt-0.5">
                      <div
                        className="h-full bg-sky-500 dark:bg-sky-400 transition-all duration-300"
                        style={{ width: `${Math.min(100, c)}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Memory & Swap Card */}
          <div className="rounded-lg bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800/80 p-2.5 space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300 font-medium">
                <MemoryStick className="w-3.5 h-3.5 text-violet-600 dark:text-violet-400" />
                <span>内存</span>
              </div>
              <span className="font-mono text-violet-600 dark:text-violet-300 font-semibold">
                {memPct.toFixed(1)}%
              </span>
            </div>
            <div className="h-2 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-violet-500 to-fuchsia-500 transition-all duration-300"
                style={{ width: `${Math.min(100, memPct)}%` }}
              />
            </div>
            <div className="flex justify-between text-[11px] text-slate-500 dark:text-slate-400 font-mono">
              <span>已用 {formatBytes(metrics.mem_used_bytes)}</span>
              <span>总计 {formatBytes(metrics.mem_total_bytes)}</span>
            </div>
            {metrics.swap_total_bytes > 0 && (
              <div className="pt-1 border-t border-slate-200 dark:border-slate-800/80 space-y-1">
                <div className="flex justify-between text-[11px] text-slate-500 dark:text-slate-400">
                  <span>Swap</span>
                  <span className="font-mono">
                    {formatBytes(metrics.swap_used_bytes)} / {formatBytes(metrics.swap_total_bytes)}
                  </span>
                </div>
                <div className="h-1.5 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-amber-500 dark:bg-amber-400 transition-all duration-300"
                    style={{ width: `${Math.min(100, swapPct)}%` }}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Network Card */}
          <div className="rounded-lg bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800/80 p-2.5 space-y-1.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300 font-medium">
                <Network className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>实时流量</span>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 text-[11px] font-mono">
              <div className="bg-white dark:bg-slate-950/60 rounded px-2 py-1 border border-slate-200 dark:border-slate-800/60">
                <div className="text-slate-400 text-[10px]">下行 RX</div>
                <div className="text-emerald-600 dark:text-emerald-400 font-semibold">
                  {formatBytes(metrics.net_rx_bytes_per_sec)}/s
                </div>
              </div>
              <div className="bg-white dark:bg-slate-950/60 rounded px-2 py-1 border border-slate-200 dark:border-slate-800/60">
                <div className="text-slate-400 text-[10px]">上行 TX</div>
                <div className="text-amber-600 dark:text-amber-300 font-semibold">
                  {formatBytes(metrics.net_tx_bytes_per_sec)}/s
                </div>
              </div>
            </div>
            <Sparkline
              data={rxSeries}
              max={netPeak}
              stroke="#10b981"
              fill="rgba(16, 185, 129, 0.14)"
              height={36}
            />
          </div>

          {/* Disk Mounts */}
          {metrics.disk_mounts.length > 0 && (
            <div className="rounded-lg bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800/80 p-2.5 space-y-2">
              <div className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300 font-medium">
                <HardDrive className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" />
                <span>磁盘挂载</span>
              </div>
              <div className="space-y-2">
                {metrics.disk_mounts.slice(0, 6).map((d, i) => (
                  <div key={`${d.mount_point}-${i}`} className="space-y-1">
                    <div className="flex justify-between text-[11px]">
                      <span className="font-mono text-slate-800 dark:text-slate-200 truncate max-w-[140px]">
                        {d.mount_point}
                      </span>
                      <span className="font-mono text-slate-500 dark:text-slate-400">
                        {formatBytes(d.used_bytes)} / {formatBytes(d.total_bytes)} (
                        {d.use_percent.toFixed(0)}%)
                      </span>
                    </div>
                    <div className="h-1.5 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all duration-300 ${
                          d.use_percent > 85
                            ? "bg-rose-500"
                            : d.use_percent > 70
                            ? "bg-amber-500 dark:bg-amber-400"
                            : "bg-cyan-500 dark:bg-cyan-400"
                        }`}
                        style={{ width: `${Math.min(100, d.use_percent)}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Top Processes */}
          {metrics.top_processes.length > 0 && (
            <div className="rounded-lg bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800/80 p-2.5 space-y-1.5">
              <div className="text-slate-700 dark:text-slate-300 font-medium">高占用进程 (Top)</div>
              <div className="overflow-x-auto">
                <table className="w-full text-[11px] font-mono">
                  <thead>
                    <tr className="text-slate-400 dark:text-slate-500 border-b border-slate-200 dark:border-slate-800">
                      <th className="text-left py-1 font-normal">PID</th>
                      <th className="text-left py-1 font-normal">进程</th>
                      <th className="text-right py-1 font-normal">CPU</th>
                      <th className="text-right py-1 font-normal">MEM</th>
                    </tr>
                  </thead>
                  <tbody>
                    {metrics.top_processes.slice(0, 10).map((p) => (
                      <tr
                        key={p.pid}
                        className="border-b border-slate-200/60 dark:border-slate-800/40 last:border-0"
                      >
                        <td className="py-1 text-slate-400 dark:text-slate-500 pr-1.5">{p.pid}</td>
                        <td
                          className="py-1 text-slate-800 dark:text-slate-200 truncate max-w-[105px]"
                          title={p.command}
                        >
                          {p.command}
                        </td>
                        <td className="py-1 text-right text-sky-600 dark:text-sky-300">
                          {p.cpu_percent.toFixed(1)}%
                        </td>
                        <td className="py-1 text-right text-violet-600 dark:text-violet-300">
                          {p.mem_percent.toFixed(1)}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </aside>
  );
};
