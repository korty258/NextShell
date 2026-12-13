pub mod linux_parser;
pub mod local_collector;

pub use linux_parser::{LinuxMetricsCollector, LINUX_PROBE_SCRIPT};
pub use local_collector::LocalMetricsCollector;

use nextshell_core::{Result, ServerMetrics};
use nextshell_terminal::SshSession;

pub async fn poll_ssh_metrics(
    ssh: &SshSession,
    collector: &mut LinuxMetricsCollector,
) -> Result<ServerMetrics> {
    let raw = ssh.exec_command(LINUX_PROBE_SCRIPT, 5).await?;
    Ok(collector.parse_sample(&raw, None))
}
