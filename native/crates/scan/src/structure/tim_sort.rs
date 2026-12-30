//! `Array.prototype.sort` as V8 runs it (TimSort with binary insertion and galloping). Only the exact algorithm gives
//! the same order when a comparator is not a total order, which two of the structure comparators are not.
const MIN_GALLOP: usize = 7;

/// Sorts `items` by `less(a, b)`: true when the JavaScript comparator would return a negative number for `(a, b)`.
/// Elements are compared by index, so `less` sees the original positions.
pub fn js_order(len: usize, less: impl Fn(usize, usize) -> bool) -> Vec<usize> {
    let mut a: Vec<usize> = (0..len).collect();
    if len < 2 {
        return a;
    }
    let mut s = Sorter { less, runs: Vec::new(), min_gallop: MIN_GALLOP };
    let min_run = min_run(len);
    let (mut low, mut remaining) = (0, len);
    while remaining != 0 {
        let mut run = s.count_run(&mut a, low, low + remaining);
        if run < min_run {
            let forced = min_run.min(remaining);
            s.binary_insertion(&mut a, low, low + forced, low + run);
            run = forced;
        }
        s.runs.push((low, run));
        s.collapse(&mut a);
        low += run;
        remaining -= run;
    }
    s.force_collapse(&mut a);
    a
}

/// `items.sort(compare)` for a comparator given as "a sorts before b".
pub fn js_sort<T>(items: Vec<T>, less: impl Fn(&T, &T) -> bool) -> Vec<T> {
    let order = js_order(items.len(), |a, b| less(&items[a], &items[b]));
    let mut slots: Vec<Option<T>> = items.into_iter().map(Some).collect();
    order.into_iter().filter_map(|i| slots[i].take()).collect()
}

fn min_run(mut n: usize) -> usize {
    let mut r = 0;
    while n >= 64 {
        r |= n & 1;
        n >>= 1;
    }
    n + r
}

struct Sorter<F> {
    less: F,
    /// (base, length) of the pending runs.
    runs: Vec<(usize, usize)>,
    min_gallop: usize,
}

impl<F: Fn(usize, usize) -> bool> Sorter<F> {
    fn binary_insertion(&self, a: &mut [usize], low: usize, high: usize, mut start: usize) {
        if low == start {
            start += 1;
        }
        while start < high {
            let pivot = a[start];
            let (mut left, mut right) = (low, start);
            while left < right {
                let mid = left + ((right - left) >> 1);
                if (self.less)(pivot, a[mid]) {
                    right = mid;
                } else {
                    left = mid + 1;
                }
            }
            a.copy_within(left..start, left + 1);
            a[left] = pivot;
            start += 1;
        }
    }

    fn count_run(&self, a: &mut [usize], low: usize, high: usize) -> usize {
        if low + 1 == high {
            return 1;
        }
        let mut run = 2;
        let descending = (self.less)(a[low + 1], a[low]);
        let mut previous = a[low + 1];
        for &current in &a[low + 2..high] {
            if (self.less)(current, previous) != descending {
                break;
            }
            previous = current;
            run += 1;
        }
        if descending {
            a[low..low + run].reverse();
        }
        run
    }

    fn invariant(&self, n: usize) -> bool {
        n < 2 || self.runs[n - 2].1 > self.runs[n - 1].1 + self.runs[n].1
    }

    fn collapse(&mut self, a: &mut [usize]) {
        while self.runs.len() > 1 {
            let mut n = self.runs.len() - 2;
            if !self.invariant(n + 1) || !self.invariant(n) {
                // both failing checks need a run below n
                if self.runs[n - 1].1 < self.runs[n + 1].1 {
                    n -= 1;
                }
                self.merge_at(a, n);
            } else if self.runs[n].1 <= self.runs[n + 1].1 {
                self.merge_at(a, n);
            } else {
                break;
            }
        }
    }

    fn force_collapse(&mut self, a: &mut [usize]) {
        while self.runs.len() > 1 {
            let mut n = self.runs.len() - 2;
            if n > 0 && self.runs[n - 1].1 < self.runs[n + 1].1 {
                n -= 1;
            }
            self.merge_at(a, n);
        }
    }

    fn merge_at(&mut self, a: &mut [usize], i: usize) {
        let (mut start_a, mut len_a) = self.runs[i];
        let (start_b, mut len_b) = self.runs[i + 1];
        self.runs[i].1 = len_a + len_b;
        self.runs.remove(i + 1);
        let k = self.gallop_right(a, a[start_b], start_a, len_a, 0);
        start_a += k;
        len_a -= k;
        if len_a == 0 {
            return;
        }
        len_b = self.gallop_left(a, a[start_a + len_a - 1], start_b, len_b, len_b - 1);
        if len_b == 0 {
            return;
        }
        if len_a <= len_b {
            self.merge_lo(a, start_a, len_a, start_b, len_b);
        } else {
            self.merge_hi(a, start_a, len_a, start_b, len_b);
        }
    }

    /// The offset k with `a[base+k-1] < key <= a[base+k]`.
    fn gallop_left(&self, a: &[usize], key: usize, base: usize, length: usize, hint: usize) -> usize {
        let (mut last, mut offset) = (0usize, 1usize);
        let (mut low, high);
        if (self.less)(a[base + hint], key) {
            let max = length - hint;
            while offset < max && (self.less)(a[base + hint + offset], key) {
                last = offset;
                offset = (offset << 1) + 1;
            }
            offset = offset.min(max);
            low = hint + last + 1;
            high = hint + offset;
        } else {
            let max = hint + 1;
            while offset < max && !(self.less)(a[base + hint - offset], key) {
                last = offset;
                offset = (offset << 1) + 1;
            }
            offset = offset.min(max);
            low = hint + 1 - offset;
            high = hint - last;
        }
        let mut high = high;
        while low < high {
            let m = low + ((high - low) >> 1);
            if (self.less)(a[base + m], key) {
                low = m + 1;
            } else {
                high = m;
            }
        }
        high
    }

    /// The offset k with `a[base+k-1] <= key < a[base+k]`.
    fn gallop_right(&self, a: &[usize], key: usize, base: usize, length: usize, hint: usize) -> usize {
        let (mut last, mut offset) = (0usize, 1usize);
        let (mut low, high);
        if (self.less)(key, a[base + hint]) {
            let max = hint + 1;
            while offset < max && (self.less)(key, a[base + hint - offset]) {
                last = offset;
                offset = (offset << 1) + 1;
            }
            offset = offset.min(max);
            low = hint + 1 - offset;
            high = hint - last;
        } else {
            let max = length - hint;
            while offset < max && !(self.less)(key, a[base + hint + offset]) {
                last = offset;
                offset = (offset << 1) + 1;
            }
            offset = offset.min(max);
            low = hint + last + 1;
            high = hint + offset;
        }
        let mut high = high;
        while low < high {
            let m = low + ((high - low) >> 1);
            if (self.less)(key, a[base + m]) {
                high = m;
            } else {
                low = m + 1;
            }
        }
        high
    }

    fn merge_lo(&mut self, a: &mut [usize], start_a: usize, mut len_a: usize, start_b: usize, mut len_b: usize) {
        let temp = a[start_a..start_a + len_a].to_vec();
        let (mut dest, mut from_temp, mut from_b) = (start_a, 0, start_b);
        a[dest] = a[from_b];
        dest += 1;
        from_b += 1;
        len_b -= 1;
        // true: copy the rest of B then the last element of the temp; false: copy what is left of the temp
        let tail_b = 'merge: {
            if len_b == 0 {
                break 'merge false;
            }
            if len_a == 1 {
                break 'merge true;
            }
            let mut min_gallop = self.min_gallop;
            loop {
                let (mut wins_a, mut wins_b) = (0, 0);
                loop {
                    if (self.less)(a[from_b], temp[from_temp]) {
                        a[dest] = a[from_b];
                        dest += 1;
                        from_b += 1;
                        wins_b += 1;
                        wins_a = 0;
                        len_b -= 1;
                        if len_b == 0 {
                            break 'merge false;
                        }
                        if wins_b >= min_gallop {
                            break;
                        }
                    } else {
                        a[dest] = temp[from_temp];
                        dest += 1;
                        from_temp += 1;
                        wins_a += 1;
                        wins_b = 0;
                        len_a -= 1;
                        if len_a == 1 {
                            break 'merge true;
                        }
                        if wins_a >= min_gallop {
                            break;
                        }
                    }
                }
                min_gallop += 1;
                loop {
                    min_gallop = (min_gallop - 1).max(1);
                    self.min_gallop = min_gallop;
                    wins_a = self.gallop_right(&temp, a[from_b], from_temp, len_a, 0);
                    if wins_a > 0 {
                        a[dest..dest + wins_a].copy_from_slice(&temp[from_temp..from_temp + wins_a]);
                        dest += wins_a;
                        from_temp += wins_a;
                        len_a -= wins_a;
                        if len_a == 1 {
                            break 'merge true;
                        }
                        // only possible with a comparator that is not consistent
                        if len_a == 0 {
                            break 'merge false;
                        }
                    }
                    a[dest] = a[from_b];
                    dest += 1;
                    from_b += 1;
                    len_b -= 1;
                    if len_b == 0 {
                        break 'merge false;
                    }
                    wins_b = self.gallop_left(a, temp[from_temp], from_b, len_b, 0);
                    if wins_b > 0 {
                        a.copy_within(from_b..from_b + wins_b, dest);
                        dest += wins_b;
                        from_b += wins_b;
                        len_b -= wins_b;
                        if len_b == 0 {
                            break 'merge false;
                        }
                    }
                    a[dest] = temp[from_temp];
                    dest += 1;
                    from_temp += 1;
                    len_a -= 1;
                    if len_a == 1 {
                        break 'merge true;
                    }
                    if wins_a < MIN_GALLOP && wins_b < MIN_GALLOP {
                        break;
                    }
                }
                min_gallop += 1;
                self.min_gallop = min_gallop;
            }
        };
        if tail_b {
            a.copy_within(from_b..from_b + len_b, dest);
            a[dest + len_b] = temp[from_temp];
        } else if len_a > 0 {
            a[dest..dest + len_a].copy_from_slice(&temp[from_temp..from_temp + len_a]);
        }
    }

    fn merge_hi(&mut self, a: &mut [usize], start_a: usize, mut len_a: usize, start_b: usize, mut len_b: usize) {
        let temp = a[start_b..start_b + len_b].to_vec();
        // one past the next slot, temp element and A element, so that nothing goes below zero
        let (mut dest, mut from_temp, mut from_a) = (start_b + len_b, len_b, start_a + len_a);
        dest -= 1;
        from_a -= 1;
        a[dest] = a[from_a];
        len_a -= 1;
        let tail_a = 'merge: {
            if len_a == 0 {
                break 'merge false;
            }
            if len_b == 1 {
                break 'merge true;
            }
            let mut min_gallop = self.min_gallop;
            loop {
                let (mut wins_a, mut wins_b) = (0, 0);
                loop {
                    if (self.less)(temp[from_temp - 1], a[from_a - 1]) {
                        dest -= 1;
                        from_a -= 1;
                        a[dest] = a[from_a];
                        wins_a += 1;
                        wins_b = 0;
                        len_a -= 1;
                        if len_a == 0 {
                            break 'merge false;
                        }
                        if wins_a >= min_gallop {
                            break;
                        }
                    } else {
                        dest -= 1;
                        from_temp -= 1;
                        a[dest] = temp[from_temp];
                        wins_b += 1;
                        wins_a = 0;
                        len_b -= 1;
                        if len_b == 1 {
                            break 'merge true;
                        }
                        if wins_b >= min_gallop {
                            break;
                        }
                    }
                }
                min_gallop += 1;
                loop {
                    min_gallop = (min_gallop - 1).max(1);
                    self.min_gallop = min_gallop;
                    let k = self.gallop_right(a, temp[from_temp - 1], start_a, len_a, len_a - 1);
                    wins_a = len_a - k;
                    if wins_a > 0 {
                        dest -= wins_a;
                        from_a -= wins_a;
                        a.copy_within(from_a..from_a + wins_a, dest);
                        len_a -= wins_a;
                        if len_a == 0 {
                            break 'merge false;
                        }
                    }
                    dest -= 1;
                    from_temp -= 1;
                    a[dest] = temp[from_temp];
                    len_b -= 1;
                    if len_b == 1 {
                        break 'merge true;
                    }
                    let k = self.gallop_left(&temp, a[from_a - 1], 0, len_b, len_b - 1);
                    wins_b = len_b - k;
                    if wins_b > 0 {
                        dest -= wins_b;
                        from_temp -= wins_b;
                        a[dest..dest + wins_b].copy_from_slice(&temp[from_temp..from_temp + wins_b]);
                        len_b -= wins_b;
                        if len_b == 1 {
                            break 'merge true;
                        }
                        if len_b == 0 {
                            break 'merge false;
                        }
                    }
                    dest -= 1;
                    from_a -= 1;
                    a[dest] = a[from_a];
                    len_a -= 1;
                    if len_a == 0 {
                        break 'merge false;
                    }
                    if wins_a < MIN_GALLOP && wins_b < MIN_GALLOP {
                        break;
                    }
                }
                min_gallop += 1;
                self.min_gallop = min_gallop;
            }
        };
        if tail_a {
            dest -= len_a;
            from_a -= len_a;
            a.copy_within(from_a..from_a + len_a, dest);
            a[dest - 1] = temp[from_temp - 1];
        } else if len_b > 0 {
            a[dest - len_b..dest].copy_from_slice(&temp[..len_b]);
        }
    }
}
