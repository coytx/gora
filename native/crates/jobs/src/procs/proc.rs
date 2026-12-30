//! Read-only view of procfs and of the cgroup's pid budget. Nothing here kills, spawns or writes.
use serde::Serialize;
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};

const CLOCK_TICKS: f64 = 100.0;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcInfo {
    pub pid: i64,
    pub ppid: i64,
    pub pgid: i64,
    /// Kernel state letter (`Z` = zombie).
    pub state: String,
    pub threads: i64,
    /// Epoch ms (boot time + ticks).
    pub started_at: f64,
    /// Raw start ticks since boot: an exact identity for a pid.
    pub start_ticks: i64,
    /// argv joined by spaces.
    pub cmd: String,
    pub cwd: Option<String>,
}

fn text(path: PathBuf) -> std::io::Result<String> {
    std::fs::read(path).map(crate::fsx::lossy)
}

fn boot_time_ms(root: &Path) -> f64 {
    let stat = text(root.join("stat")).unwrap_or_default();
    let line = stat.split('\n').find(|line| line.starts_with("btime "));
    line.and_then(|line| line[6..].trim().parse::<f64>().ok()).filter(|s| s.is_finite()).map_or(0.0, |s| s * 1000.0)
}

/// One process; `None` when it vanished while being read.
pub fn read_process(pid: i64, root: &Path, boot: f64) -> Option<ProcInfo> {
    let dir = root.join(pid.to_string());
    let stat = text(dir.join("stat")).ok()?;
    let after = stat.rfind(')').map_or(1, |at| at + 2);
    let fields: Vec<&str> = stat.get(after..).unwrap_or("").split(' ').collect();
    let number = |i: usize| fields.get(i).and_then(|f| f.trim().parse::<i64>().ok()).unwrap_or(0);
    let ticks = number(19);
    let cmd = text(dir.join("cmdline")).unwrap_or_default().split('\0').filter(|a| !a.is_empty()).collect::<Vec<_>>().join(" ");
    let cwd = std::fs::read_link(dir.join("cwd")).ok().map(|p| p.to_string_lossy().into_owned());
    Some(ProcInfo {
        pid,
        ppid: number(1),
        pgid: number(2),
        state: fields.first().copied().unwrap_or("?").to_owned(),
        threads: Some(number(17)).filter(|n| *n != 0).unwrap_or(1),
        start_ticks: ticks,
        started_at: boot + (ticks as f64 / CLOCK_TICKS) * 1000.0,
        cmd,
        cwd,
    })
}

/// The numeric entries of procfs, in the order Node's `readdir` gives (bytewise).
fn pids(root: &Path) -> Vec<i64> {
    let names = crate::fsx::names(root).unwrap_or_default();
    names.iter().filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())).filter_map(|n| n.parse().ok()).collect()
}

/// Every live (non-zombie) process this reader can see.
pub fn read_process_table(root: &Path) -> Vec<ProcInfo> {
    let boot = boot_time_ms(root);
    pids(root).into_iter().filter_map(|pid| read_process(pid, root, boot)).filter(|info| info.state != "Z").collect()
}

/// Listening TCP ports of the pids given (socket inodes of `net/tcp{,6}` matched to fd links).
pub fn read_listening_ports(wanted: &[i64], root: &Path) -> HashMap<i64, Vec<u16>> {
    let mut inode_port: HashMap<String, u16> = HashMap::new();
    for file in ["tcp", "tcp6"] {
        let Ok(table) = text(root.join("net").join(file)) else { continue };
        for line in table.split('\n').skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            // sl local rem st ... inode(9); state 0A = LISTEN
            if cols.len() < 10 || cols[3] != "0A" {
                continue;
            }
            if let Some(port) = cols[1].split(':').nth(1).and_then(|hex| u16::from_str_radix(hex, 16).ok()) {
                inode_port.insert(cols[9].to_owned(), port);
            }
        }
    }
    let mut result = HashMap::new();
    if inode_port.is_empty() {
        return result;
    }
    for &pid in wanted {
        let dir = root.join(pid.to_string()).join("fd");
        let Ok(fds) = std::fs::read_dir(&dir) else { continue };
        let mut ports = BTreeSet::new();
        for fd in fds.flatten() {
            let Ok(link) = std::fs::read_link(fd.path()) else { continue };
            let port = link
                .to_str()
                .and_then(|l| l.strip_prefix("socket:[")?.strip_suffix(']'))
                .and_then(|inode| inode_port.get(inode));
            ports.extend(port.copied());
        }
        if !ports.is_empty() {
            result.insert(pid, ports.into_iter().collect());
        }
    }
    result
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct PidBudget {
    /// Processes and threads in the cgroup right now.
    pub current: f64,
    pub max: Option<f64>,
    pub share: Option<f64>,
}

/// JavaScript's `Number(text.trim())` for the digits these files hold.
fn number(text: &str) -> Option<f64> {
    let text = gora_files::jsutil::js_trim(text);
    if text.is_empty() {
        return Some(0.0);
    }
    text.parse::<f64>().ok().filter(|n| n.is_finite())
}

/// The container's pid budget (cgroup v2, then v1 under `pids/`).
pub fn read_pid_budget(cgroup_root: &Path) -> Option<PidBudget> {
    for dir in [cgroup_root.to_owned(), cgroup_root.join("pids")] {
        let (Ok(current), Ok(raw_max)) = (text(dir.join("pids.current")), text(dir.join("pids.max"))) else { continue };
        let Some(current) = number(&current) else { continue };
        let limit = (gora_files::jsutil::js_trim(&raw_max) != "max").then(|| number(&raw_max)).flatten().filter(|max| *max > 0.0);
        return Some(PidBudget { current, max: limit, share: limit.map(|limit| current / limit) });
    }
    None
}
