//! The threads that read and parse files. Parsing recurses as deep as the source nests, far past the default stack.
use std::sync::LazyLock;

static POOL: LazyLock<Option<rayon::ThreadPool>> = LazyLock::new(|| {
    let threads = std::thread::available_parallelism().map_or(1, usize::from).min(8);
    rayon::ThreadPoolBuilder::new().num_threads(threads).stack_size(128 << 20).thread_name(|i| format!("gora-scan-{i}")).build().ok()
});

/// `list.map(f)` with the results in the order of the list. Without a pool the calling thread does the work.
pub fn map<T: Sync, R: Send>(list: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    use rayon::prelude::*;
    match POOL.as_ref() {
        Some(pool) => pool.install(|| list.par_iter().with_max_len(1).map(&f).collect()),
        None => list.iter().map(f).collect(),
    }
}
