use chrono::Utc;
use nextshell_core::{DiskMountMetric, NetInterfaceMetric, ProcessMetric, ServerMetrics};
use std::collections::HashMap;

/// Compact single-roundtrip POSIX Linux telemetry probe (zero agent required).
pub const LINUX_PROBE_SCRIPT: &str = concat!(
    "printf '===HOST===\\n'; hostname 2>/dev/null; uname -r 2>/dev/null; ",
    "(grep -m1 '^PRETTY_NAME=' /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d '\"' || uname -s); ",
    "printf '===UPTIME===\\n'; cat /proc/uptime 2>/dev/null; ",
    "printf '===LOAD===\\n'; cat /proc/loadavg 2>/dev/null; ",
    "printf '===STAT===\\n'; grep '^cpu' /proc/stat 2>/dev/null; ",
    "printf '===MEM===\\n'; cat /proc/meminfo 2>/dev/null; ",
    "printf '===NET===\\n'; cat /proc/net/dev 2>/dev/null; ",
    "printf '===DF===\\n'; df -P -B1 2>/dev/null || df -P -k 2>/dev/null; ",
    "printf '===PS===\\n'; ps -eo pid,user:16,%cpu,%mem,comm --sort=-%cpu 2>/dev/null | head -n 13 || ps -eo pid,user,%cpu,%mem,comm 2>/dev/null | head -n 13"
);

#[derive(Debug, Clone, Copy, Default)]
struct CpuTimes {
    total: u64,
    idle: u64,
}

#[derive(Debug, Clone, Copy, Default)]
struct NetSample {
    rx_bytes: u64,
    tx_bytes: u64,
}

#[derive(Default)]
pub struct LinuxMetricsCollector {
    prev_ts_ms: Option<i64>,
    prev_cpu: HashMap<String, CpuTimes>,
    prev_net: HashMap<String, NetSample>,
}

impl LinuxMetricsCollector {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn parse_sample(&mut self, raw: &str, now_ms: Option<i64>) -> ServerMetrics {
        let ts = now_ms.unwrap_or_else(|| Utc::now().timestamp_millis());
        let sections = split_sections(raw);

        let mut metrics = ServerMetrics {
            timestamp_ms: ts,
            source: "ssh".into(),
            ..Default::default()
        };

        // Host / OS / Kernel
        if let Some(sec) = sections.get("HOST") {
            let lines: Vec<&str> = sec.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
            if let Some(h) = lines.first() {
                metrics.hostname = (*h).to_string();
            }
            if let Some(k) = lines.get(1) {
                metrics.kernel = (*k).to_string();
            }
            if let Some(os) = lines.get(2) {
                metrics.os_info = (*os).to_string();
            }
        }

        // Uptime
        if let Some(sec) = sections.get("UPTIME") {
            if let Some(first) = sec.split_whitespace().next() {
                if let Ok(secs) = first.parse::<f64>() {
                    metrics.uptime_secs = secs as u64;
                }
            }
        }

        // Load average
        if let Some(sec) = sections.get("LOAD") {
            let parts: Vec<f64> = sec
                .split_whitespace()
                .take(3)
                .filter_map(|p| p.parse::<f64>().ok())
                .collect();
            if parts.len() == 3 {
                metrics.load_avg = [parts[0], parts[1], parts[2]];
            }
        }

        // CPU usage from /proc/stat delta
        if let Some(sec) = sections.get("STAT") {
            let mut cur_cpu: HashMap<String, CpuTimes> = HashMap::new();
            let mut core_entries: Vec<(usize, f32)> = Vec::new();

            for line in sec.lines() {
                let parts: Vec<&str> = line.split_whitespace().collect();
                if parts.len() < 5 || !parts[0].starts_with("cpu") {
                    continue;
                }
                let label = parts[0].to_string();
                let nums: Vec<u64> = parts[1..]
                    .iter()
                    .filter_map(|v| v.parse::<u64>().ok())
                    .collect();
                if nums.len() < 4 {
                    continue;
                }
                let idle = nums[3] + nums.get(4).copied().unwrap_or(0);
                let total: u64 = nums.iter().sum();
                let sample = CpuTimes { total, idle };

                let pct = if let Some(prev) = self.prev_cpu.get(&label) {
                    let dt = sample.total.saturating_sub(prev.total);
                    let di = sample.idle.saturating_sub(prev.idle);
                    if dt > 0 {
                        ((dt.saturating_sub(di)) as f64 / dt as f64 * 100.0).clamp(0.0, 100.0)
                            as f32
                    } else {
                        0.0
                    }
                } else {
                    0.0
                };

                if label == "cpu" {
                    metrics.cpu_total_percent = pct;
                } else if let Ok(core_idx) = label[3..].parse::<usize>() {
                    core_entries.push((core_idx, pct));
                }
                cur_cpu.insert(label, sample);
            }
            core_entries.sort_by_key(|(idx, _)| *idx);
            metrics.cpu_cores_percent = core_entries.into_iter().map(|(_, p)| p).collect();
            self.prev_cpu = cur_cpu;
        }

        // Memory from /proc/meminfo (values in kB)
        if let Some(sec) = sections.get("MEM") {
            let mut kv: HashMap<&str, u64> = HashMap::new();
            for line in sec.lines() {
                if let Some((k, rest)) = line.split_once(':') {
                    if let Some(num_str) = rest.split_whitespace().next() {
                        if let Ok(kb) = num_str.parse::<u64>() {
                            kv.insert(k.trim(), kb * 1024);
                        }
                    }
                }
            }
            let total = kv.get("MemTotal").copied().unwrap_or(0);
            let free = kv.get("MemFree").copied().unwrap_or(0);
            let buffers = kv.get("Buffers").copied().unwrap_or(0);
            let cached = kv.get("Cached").copied().unwrap_or(0)
                + kv.get("SReclaimable").copied().unwrap_or(0);
            let avail = kv
                .get("MemAvailable")
                .copied()
                .unwrap_or_else(|| free.saturating_add(buffers).saturating_add(cached));

            metrics.mem_total_bytes = total;
            metrics.mem_cached_bytes = buffers.saturating_add(cached);
            metrics.mem_used_bytes = total.saturating_sub(avail);

            let swap_total = kv.get("SwapTotal").copied().unwrap_or(0);
            let swap_free = kv.get("SwapFree").copied().unwrap_or(0);
            metrics.swap_total_bytes = swap_total;
            metrics.swap_used_bytes = swap_total.saturating_sub(swap_free);
        }

        // Network from /proc/net/dev
        if let Some(sec) = sections.get("NET") {
            let elapsed_secs = self
                .prev_ts_ms
                .map(|p| (ts - p).max(1) as f64 / 1000.0)
                .unwrap_or(0.0);
            let mut cur_net: HashMap<String, NetSample> = HashMap::new();
            let mut total_rx_rate = 0.0_f64;
            let mut total_tx_rate = 0.0_f64;
            let mut ifaces = Vec::new();

            for line in sec.lines() {
                let Some((name_part, stats_part)) = line.split_once(':') else {
                    continue;
                };
                let name = name_part.trim().to_string();
                let nums: Vec<u64> = stats_part
                    .split_whitespace()
                    .filter_map(|v| v.parse::<u64>().ok())
                    .collect();
                if nums.len() < 10 {
                    continue;
                }
                let rx_bytes = nums[0];
                let tx_bytes = nums[8];

                let (rx_rate, tx_rate) = if elapsed_secs > 0.0 {
                    if let Some(prev) = self.prev_net.get(&name) {
                        (
                            rx_bytes.saturating_sub(prev.rx_bytes) as f64 / elapsed_secs,
                            tx_bytes.saturating_sub(prev.tx_bytes) as f64 / elapsed_secs,
                        )
                    } else {
                        (0.0, 0.0)
                    }
                } else {
                    (0.0, 0.0)
                };

                if name != "lo" {
                    total_rx_rate += rx_rate;
                    total_tx_rate += tx_rate;
                }
                ifaces.push(NetInterfaceMetric {
                    name: name.clone(),
                    rx_bytes_per_sec: rx_rate,
                    tx_bytes_per_sec: tx_rate,
                    total_rx_bytes: rx_bytes,
                    total_tx_bytes: tx_bytes,
                });
                cur_net.insert(name, NetSample { rx_bytes, tx_bytes });
            }

            metrics.net_rx_bytes_per_sec = total_rx_rate;
            metrics.net_tx_bytes_per_sec = total_tx_rate;
            metrics.net_interfaces = ifaces;
            self.prev_net = cur_net;
        }

        // Disks from df -P -B1 (or fallback -k)
        if let Some(sec) = sections.get("DF") {
            let mut multiplier = 1u64;
            let mut mounts = Vec::new();
            for (idx, line) in sec.lines().enumerate() {
                if idx == 0 {
                    if line.contains("1024-blocks") || line.contains("1K-blocks") {
                        multiplier = 1024;
                    }
                    continue;
                }
                let parts: Vec<&str> = line.split_whitespace().collect();
                if parts.len() < 6 {
                    continue;
                }
                let fs_name = parts[0];
                let mount_point = parts[5..].join(" ");
                if (fs_name == "tmpfs"
                    || fs_name == "devtmpfs"
                    || fs_name == "udev"
                    || fs_name.starts_with("/dev/loop"))
                    && mount_point != "/"
                {
                    continue;
                }
                let total = parts[1].parse::<u64>().unwrap_or(0).saturating_mul(multiplier);
                let used = parts[2].parse::<u64>().unwrap_or(0).saturating_mul(multiplier);
                let avail = parts[3].parse::<u64>().unwrap_or(0).saturating_mul(multiplier);
                let use_pct = parts[4]
                    .trim_end_matches('%')
                    .parse::<f32>()
                    .unwrap_or_else(|_| {
                        if total > 0 {
                            (used as f64 / total as f64 * 100.0) as f32
                        } else {
                            0.0
                        }
                    });
                if total == 0 {
                    continue;
                }
                mounts.push(DiskMountMetric {
                    filesystem: fs_name.to_string(),
                    mount_point,
                    total_bytes: total,
                    used_bytes: used,
                    avail_bytes: avail,
                    use_percent: use_pct,
                });
            }
            metrics.disk_mounts = mounts;
        }

        // Top processes
        if let Some(sec) = sections.get("PS") {
            let mut procs = Vec::new();
            for (idx, line) in sec.lines().enumerate() {
                if idx == 0 {
                    continue;
                }
                let parts: Vec<&str> = line.split_whitespace().collect();
                if parts.len() < 5 {
                    continue;
                }
                let Ok(pid) = parts[0].parse::<u32>() else {
                    continue;
                };
                procs.push(ProcessMetric {
                    pid,
                    user: parts[1].to_string(),
                    cpu_percent: parts[2].parse::<f32>().unwrap_or(0.0),
                    mem_percent: parts[3].parse::<f32>().unwrap_or(0.0),
                    command: parts[4..].join(" "),
                });
            }
            metrics.top_processes = procs;
        }

        self.prev_ts_ms = Some(ts);
        metrics
    }
}

fn split_sections(raw: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut current: Option<String> = None;
    let mut buf = String::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("===") && trimmed.ends_with("===") && trimmed.len() > 6 {
            if let Some(key) = current.take() {
                map.insert(key, std::mem::take(&mut buf));
            }
            current = Some(trimmed[3..trimmed.len() - 3].to_string());
        } else if current.is_some() {
            buf.push_str(line);
            buf.push('\n');
        }
    }
    if let Some(key) = current {
        map.insert(key, buf);
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_1: &str = r#"===HOST===
prod-api-01
6.1.0-18-amd64
Debian GNU/Linux 12 (bookworm)
===UPTIME===
86450.25 170000.00
===LOAD===
0.42 0.38 0.31 2/248 12345
===STAT===
cpu  1000 0 500 8500 0 0 0 0 0 0
cpu0 500 0 250 4250 0 0 0 0 0 0
cpu1 500 0 250 4250 0 0 0 0 0 0
===MEM===
MemTotal:        8000000 kB
MemFree:         1000000 kB
MemAvailable:    5000000 kB
Buffers:          500000 kB
Cached:          2500000 kB
SwapTotal:       2000000 kB
SwapFree:        1500000 kB
===NET===
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 100000 100 0 0 0 0 0 0 100000 100 0 0 0 0 0 0
  eth0: 1000000 500 0 0 0 0 0 0 500000 400 0 0 0 0 0 0
===DF===
Filesystem     1B-blocks        Used   Available Capacity Mounted on
/dev/sda1     100000000000 40000000000 60000000000      40% /
tmpfs           4000000000    10000000  3990000000       1% /run
===PS===
  PID USER             %CPU %MEM COMMAND
  812 www-data         24.5  4.2 nginx
  901 postgres         12.0 18.5 postgres
"#;

    const SAMPLE_2: &str = r#"===HOST===
prod-api-01
6.1.0-18-amd64
Debian GNU/Linux 12 (bookworm)
===UPTIME===
86452.25 170002.00
===LOAD===
0.50 0.40 0.32 2/248 12346
===STAT===
cpu  1300 0 600 9100 0 0 0 0 0 0
cpu0 700 0 300 4500 0 0 0 0 0 0
cpu1 600 0 300 4600 0 0 0 0 0 0
===MEM===
MemTotal:        8000000 kB
MemFree:         1000000 kB
MemAvailable:    5000000 kB
Buffers:          500000 kB
Cached:          2500000 kB
SwapTotal:       2000000 kB
SwapFree:        1500000 kB
===NET===
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 120000 120 0 0 0 0 0 0 120000 120 0 0 0 0 0 0
  eth0: 1200000 600 0 0 0 0 0 0 600000 450 0 0 0 0 0 0
===DF===
Filesystem     1B-blocks        Used   Available Capacity Mounted on
/dev/sda1     100000000000 40000000000 60000000000      40% /
===PS===
  PID USER             %CPU %MEM COMMAND
  812 www-data         24.5  4.2 nginx
  901 postgres         12.0 18.5 postgres
"#;

    #[test]
    fn parses_linux_delta_metrics_accurately() {
        let mut collector = LinuxMetricsCollector::new();
        let m1 = collector.parse_sample(SAMPLE_1, Some(10_000));
        assert_eq!(m1.hostname, "prod-api-01");
        assert_eq!(m1.kernel, "6.1.0-18-amd64");
        assert_eq!(m1.os_info, "Debian GNU/Linux 12 (bookworm)");
        assert_eq!(m1.uptime_secs, 86450);
        assert_eq!(m1.mem_total_bytes, 8_000_000 * 1024);
        assert_eq!(m1.mem_used_bytes, 3_000_000 * 1024);
        assert_eq!(m1.disk_mounts.len(), 1);
        assert_eq!(m1.disk_mounts[0].mount_point, "/");
        assert_eq!(m1.top_processes.len(), 2);
        assert_eq!(m1.top_processes[0].command, "nginx");

        // 2 seconds later: cpu total delta = (1300+600+9100)-(1000+500+8500) = 1000, idle delta = 600 => 40%
        // eth0 rx delta = 200_000 / 2s = 100_000 B/s; tx delta = 100_000 / 2s = 50_000 B/s (lo excluded)
        let m2 = collector.parse_sample(SAMPLE_2, Some(12_000));
        assert!((m2.cpu_total_percent - 40.0).abs() < 0.01);
        assert_eq!(m2.cpu_cores_percent.len(), 2);
        assert!((m2.cpu_cores_percent[0] - 50.0).abs() < 0.01);
        assert!((m2.cpu_cores_percent[1] - 30.0).abs() < 0.01);
        assert!((m2.net_rx_bytes_per_sec - 100_000.0).abs() < 1.0);
        assert!((m2.net_tx_bytes_per_sec - 50_000.0).abs() < 1.0);
    }
}
