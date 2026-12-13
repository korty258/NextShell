use chrono::Utc;
use nextshell_core::{DiskMountMetric, NetInterfaceMetric, ProcessMetric, ServerMetrics};
use sysinfo::{Disks, Networks, System};

pub struct LocalMetricsCollector {
    sys: System,
    networks: Networks,
    disks: Disks,
    prev_ts_ms: Option<i64>,
}

impl LocalMetricsCollector {
    pub fn new() -> Self {
        let mut sys = System::new_all();
        sys.refresh_cpu_all();
        let networks = Networks::new_with_refreshed_list();
        let disks = Disks::new_with_refreshed_list();
        Self {
            sys,
            networks,
            disks,
            prev_ts_ms: Some(Utc::now().timestamp_millis()),
        }
    }

    pub fn sample(&mut self) -> ServerMetrics {
        let now_ms = Utc::now().timestamp_millis();
        let elapsed_secs = self
            .prev_ts_ms
            .map(|p| (now_ms - p).max(1) as f64 / 1000.0)
            .unwrap_or(1.0);
        self.prev_ts_ms = Some(now_ms);

        self.sys.refresh_cpu_all();
        self.sys.refresh_memory();
        self.sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
        self.networks.refresh(true);
        self.disks.refresh(true);

        let load = System::load_average();
        let total_mem = self.sys.total_memory();
        let used_mem = self.sys.used_memory();

        let mut total_rx_rate = 0.0_f64;
        let mut total_tx_rate = 0.0_f64;
        let mut net_interfaces = Vec::new();
        for (name, data) in &self.networks {
            let rx_rate = data.received() as f64 / elapsed_secs;
            let tx_rate = data.transmitted() as f64 / elapsed_secs;
            if !name.to_lowercase().contains("loopback") && name != "lo" {
                total_rx_rate += rx_rate;
                total_tx_rate += tx_rate;
            }
            net_interfaces.push(NetInterfaceMetric {
                name: name.clone(),
                rx_bytes_per_sec: rx_rate,
                tx_bytes_per_sec: tx_rate,
                total_rx_bytes: data.total_received(),
                total_tx_bytes: data.total_transmitted(),
            });
        }

        let disk_mounts: Vec<DiskMountMetric> = self
            .disks
            .iter()
            .filter(|d| d.total_space() > 0)
            .map(|d| {
                let total = d.total_space();
                let avail = d.available_space();
                let used = total.saturating_sub(avail);
                let pct = (used as f64 / total as f64 * 100.0) as f32;
                DiskMountMetric {
                    filesystem: d.name().to_string_lossy().into_owned(),
                    mount_point: d.mount_point().to_string_lossy().into_owned(),
                    total_bytes: total,
                    used_bytes: used,
                    avail_bytes: avail,
                    use_percent: pct,
                }
            })
            .collect();

        let cpu_count = self.sys.cpus().len().max(1) as f32;
        let mut procs: Vec<ProcessMetric> = self
            .sys
            .processes()
            .values()
            .map(|p| {
                let mem_pct = if total_mem > 0 {
                    (p.memory() as f64 / total_mem as f64 * 100.0) as f32
                } else {
                    0.0
                };
                ProcessMetric {
                    pid: p.pid().as_u32(),
                    user: p
                        .user_id()
                        .map(|u| u.to_string())
                        .unwrap_or_else(|| "-".into()),
                    cpu_percent: (p.cpu_usage() / cpu_count).clamp(0.0, 100.0),
                    mem_percent: mem_pct,
                    command: p.name().to_string_lossy().into_owned(),
                }
            })
            .collect();
        procs.sort_by(|a, b| {
            b.cpu_percent
                .partial_cmp(&a.cpu_percent)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        procs.truncate(12);

        ServerMetrics {
            timestamp_ms: now_ms,
            source: "local".into(),
            hostname: System::host_name().unwrap_or_else(|| "localhost".into()),
            os_info: System::long_os_version().unwrap_or_else(|| std::env::consts::OS.into()),
            kernel: System::kernel_version().unwrap_or_default(),
            uptime_secs: System::uptime(),
            load_avg: [load.one, load.five, load.fifteen],
            cpu_total_percent: self.sys.global_cpu_usage(),
            cpu_cores_percent: self.sys.cpus().iter().map(|c| c.cpu_usage()).collect(),
            mem_total_bytes: total_mem,
            mem_used_bytes: used_mem,
            mem_cached_bytes: 0,
            swap_total_bytes: self.sys.total_swap(),
            swap_used_bytes: self.sys.used_swap(),
            net_rx_bytes_per_sec: total_rx_rate,
            net_tx_bytes_per_sec: total_tx_rate,
            net_interfaces,
            disk_mounts,
            top_processes: procs,
        }
    }
}

impl Default for LocalMetricsCollector {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_local_host_metrics() {
        let mut collector = LocalMetricsCollector::new();
        let m = collector.sample();
        assert_eq!(m.source, "local");
        assert!(m.mem_total_bytes > 0);
        assert!(!m.cpu_cores_percent.is_empty());
    }
}
