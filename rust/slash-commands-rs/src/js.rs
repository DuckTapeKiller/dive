//! JS values that JSON cannot express, and the JSON transport of the bindings.

#![forbid(unsafe_code)]

const MARKER_KEYS: [&str; 11] = [
    "$undefined",
    "$utf16",
    "$num",
    "$bigint",
    "$date",
    "$regexp",
    "$bytes",
    "$buffer",
    "$map",
    "$set",
    "$object",
];

fn is_marker_object(o: &serde_json::Map<String, serde_json::Value>) -> bool {
    o.len() == 1
        && o.keys()
            .next()
            .is_some_and(|k| MARKER_KEYS.contains(&k.as_str()))
}

fn parse_json_value(text: &str) -> Result<serde_json::Value, String> {
    let mut de = serde_json::Deserializer::from_str(text);
    de.disable_recursion_limit();
    let value = <serde_json::Value as serde::Deserialize>::deserialize(&mut de)
        .map_err(|e| format!("TypeError: {e}"))?;
    de.end().map_err(|e| format!("TypeError: {e}"))?;
    Ok(value)
}

fn unwrap_object_markers(value: serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.into_iter().map(unwrap_object_markers).collect())
        }
        serde_json::Value::Object(mut o) => {
            if o.len() == 1
                && o.get("$object")
                    .and_then(serde_json::Value::as_object)
                    .is_some_and(is_marker_object)
                && let Some(serde_json::Value::Object(inner)) = o.remove("$object")
            {
                return serde_json::Value::Object(
                    inner
                        .into_iter()
                        .map(|(k, v)| (k, unwrap_object_markers(v)))
                        .collect(),
                );
            }
            serde_json::Value::Object(
                o.into_iter()
                    .map(|(k, v)| (k, unwrap_object_markers(v)))
                    .collect(),
            )
        }
        other => other,
    }
}

fn is_json_marker_key_token(key_token: &str) -> bool {
    if let Some(inner) = key_token
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        && !inner.contains('\\')
    {
        return MARKER_KEYS.contains(&inner);
    }
    serde_json::from_str::<String>(key_token)
        .ok()
        .is_some_and(|k| MARKER_KEYS.contains(&k.as_str()))
}

struct JsonMarkerEscaper<'a> {
    bytes: &'a [u8],
    pos: usize,
    /// Output offsets of the objects to wrap under `$object`, spliced in at the end.
    wraps: Vec<usize>,
}

impl<'a> JsonMarkerEscaper<'a> {
    fn skip_ws(&mut self) {
        while matches!(self.bytes.get(self.pos), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.pos += 1;
        }
    }

    fn scan_string(&mut self) -> &'a str {
        let start = self.pos;
        self.pos += 1;
        while let Some(&b) = self.bytes.get(self.pos) {
            self.pos += 1;
            if b == b'\\' {
                if self.pos < self.bytes.len() {
                    self.pos += 1;
                }
            } else if b == b'"' {
                break;
            }
        }
        std::str::from_utf8(&self.bytes[start..self.pos]).unwrap_or("")
    }

    fn write_escaped(&mut self, out: &mut String) {
        self.skip_ws();
        match self.bytes.get(self.pos) {
            Some(b'{') => self.write_object(out),
            Some(b'[') => self.write_array(out),
            Some(b'"') => out.push_str(self.scan_string()),
            Some(_) => {
                let start = self.pos;
                while let Some(&b) = self.bytes.get(self.pos) {
                    if matches!(b, b',' | b'}' | b']' | b' ' | b'\t' | b'\n' | b'\r') {
                        break;
                    }
                    self.pos += 1;
                }
                if let Ok(tok) = std::str::from_utf8(&self.bytes[start..self.pos]) {
                    out.push_str(tok);
                }
            }
            None => {}
        }
    }

    fn write_array(&mut self, out: &mut String) {
        self.pos += 1;
        out.push('[');
        let mut first = true;
        loop {
            self.skip_ws();
            if self.bytes.get(self.pos) == Some(&b']') {
                self.pos += 1;
                break;
            }
            if !first {
                out.push(',');
            }
            first = false;
            self.write_escaped(out);
            self.skip_ws();
            match self.bytes.get(self.pos) {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    break;
                }
                _ => break,
            }
        }
        out.push(']');
    }

    fn write_object(&mut self, out: &mut String) {
        self.pos += 1;
        self.skip_ws();
        if self.bytes.get(self.pos) == Some(&b'}') {
            self.pos += 1;
            out.push_str("{}");
            return;
        }
        let obj_start = out.len();
        out.push('{');
        let mut entry_count = 0usize;
        let mut first_key: Option<&'a str> = None;
        loop {
            self.skip_ws();
            if self.bytes.get(self.pos) != Some(&b'"') {
                break;
            }
            if entry_count > 0 {
                out.push(',');
            }
            let key = self.scan_string();
            if entry_count == 0 {
                first_key = Some(key);
            }
            entry_count += 1;
            out.push_str(key);
            out.push(':');
            self.skip_ws();
            if self.bytes.get(self.pos) == Some(&b':') {
                self.pos += 1;
            }
            self.write_escaped(out);
            self.skip_ws();
            match self.bytes.get(self.pos) {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    break;
                }
                _ => break,
            }
        }
        out.push('}');
        if entry_count == 1 && first_key.is_some_and(is_json_marker_key_token) {
            self.wraps.push(obj_start);
            out.push('}');
        }
    }
}

fn escape_json_markers(text: &str) -> String {
    let mut escaper = JsonMarkerEscaper {
        bytes: text.as_bytes(),
        pos: 0,
        wraps: Vec::new(),
    };
    let mut out = String::with_capacity(text.len());
    escaper.write_escaped(&mut out);
    if escaper.wraps.is_empty() {
        return out;
    }
    escaper.wraps.sort_unstable();
    let prefix = "{\"$object\":";
    let mut wrapped = String::with_capacity(out.len() + escaper.wraps.len() * prefix.len());
    let mut done = 0;
    for at in escaper.wraps {
        wrapped.push_str(&out[done..at]);
        wrapped.push_str(prefix);
        done = at;
    }
    wrapped.push_str(&out[done..]);
    wrapped
}

/// Reads a structured argument sent by `index.cjs`.
pub fn from_json<T: serde::de::DeserializeOwned>(text: &str) -> Result<T, String> {
    if text == "{\"$undefined\":true}" {
        if let Ok(value) = serde_json::from_str::<T>(text) {
            return Ok(value);
        }
        return serde_json::from_str::<T>("null").map_err(|e| format!("TypeError: {e}"));
    }
    let mut de = serde_json::Deserializer::from_str(text);
    de.disable_recursion_limit();
    let value =
        <T as serde::Deserialize>::deserialize(&mut de).map_err(|e| format!("TypeError: {e}"))?;
    de.end().map_err(|e| format!("TypeError: {e}"))?;
    Ok(value)
}

/// Reads a typed structured argument sent by `index.cjs`, unwrapping `$object` marker escapes.
pub fn from_plain_json<T: serde::de::DeserializeOwned>(text: &str) -> Result<T, String> {
    if text == "{\"$undefined\":true}" {
        return serde_json::from_str::<T>("null").map_err(|e| format!("TypeError: {e}"));
    }
    if !text.contains("\"$object\"") {
        return from_json(text);
    }
    let value = unwrap_object_markers(parse_json_value(text)?);
    serde_json::from_value(value).map_err(|e| format!("TypeError: {e}"))
}

/// Writes a structured result for `index.cjs`.
pub fn to_json<T: serde::Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|e| e.to_string())
}

/// Writes a typed structured result for `index.cjs`, escaping marker-shaped objects under `$object`.
pub fn to_plain_json<T: serde::Serialize>(value: &T) -> Result<String, String> {
    let text = serde_json::to_string(value).map_err(|e| e.to_string())?;
    if !text.contains("\"$") && !text.contains("\\u0024") {
        return Ok(text);
    }
    Ok(escape_json_markers(&text))
}

/// JS `undefined` inside a structured value: `{ a: undefined }` is not `{ a: null }`.
pub fn undefined() -> serde_json::Value {
    serde_json::json!({ "$undefined": true })
}

/// Whether a structured value received from JS was `undefined`.
pub fn is_undefined(value: &serde_json::Value) -> bool {
    value.as_object().is_some_and(|o| {
        o.len() == 1 && o.get("$undefined") == Some(&serde_json::Value::Bool(true))
    })
}

/// A JS string from UTF-16 code units: a plain string when well-formed, else a marker that
/// `index.cjs` turns into the exact JS string, lone surrogates included.
pub fn utf16_string(units: &[u16]) -> serde_json::Value {
    match String::from_utf16(units) {
        Ok(s) => serde_json::Value::String(s),
        Err(_) => serde_json::json!({ "$utf16": units }),
    }
}

/// The UTF-16 code units of a string received from JS, plain or marked.
pub fn string_units(value: &serde_json::Value) -> Option<Vec<u16>> {
    match value {
        serde_json::Value::String(s) => Some(s.encode_utf16().collect()),
        serde_json::Value::Object(o) if o.len() == 1 => o
            .get("$utf16")?
            .as_array()?
            .iter()
            .map(|u| u.as_u64().and_then(|u| u16::try_from(u).ok()))
            .collect(),
        _ => None,
    }
}

/// A JS number inside a structured value. JSON has no NaN, Infinity or -0: those cross as
/// `{"$num": "NaN"}` and friends, which `index.cjs` turns back into numbers.
pub fn number(n: f64) -> serde_json::Value {
    if n.is_nan() {
        serde_json::json!({ "$num": "NaN" })
    } else if n.is_infinite() {
        serde_json::json!({ "$num": if n > 0.0 { "Infinity" } else { "-Infinity" } })
    } else if n == 0.0 && n.is_sign_negative() {
        serde_json::json!({ "$num": "-0" })
    } else if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        serde_json::Value::from(n as i64)
    } else {
        serde_json::Value::from(n)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct RegExp {
    pub source: String,
    pub flags: String,
}

impl RegExp {
    pub fn from_value(value: &serde_json::Value) -> Option<Self> {
        let inner = value
            .as_object()
            .filter(|o| o.len() == 1)?
            .get("$regexp")?
            .as_object()?;
        Some(Self {
            source: inner.get("source")?.as_str()?.to_string(),
            flags: inner.get("flags")?.as_str()?.to_string(),
        })
    }

    pub fn to_value(&self) -> serde_json::Value {
        serde_json::json!({ "$regexp": { "source": self.source, "flags": self.flags } })
    }
}

impl serde::Serialize for RegExp {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serde::Serialize::serialize(&self.to_value(), serializer)
    }
}

impl<'de> serde::Deserialize<'de> for RegExp {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = <serde_json::Value as serde::Deserialize>::deserialize(deserializer)?;
        Self::from_value(&value)
            .ok_or_else(|| serde::de::Error::custom(format!("expected a RegExp, got {value}")))
    }
}

/// A number received from JS inside a structured value, plain or marked.
pub fn as_number(value: &serde_json::Value) -> Option<f64> {
    match value {
        serde_json::Value::Number(n) => n.as_f64(),
        serde_json::Value::Object(o) if o.len() == 1 => match o.get("$num")?.as_str()? {
            "NaN" => Some(f64::NAN),
            "Infinity" => Some(f64::INFINITY),
            "-Infinity" => Some(f64::NEG_INFINITY),
            "-0" => Some(-0.0),
            _ => None,
        },
        _ => None,
    }
}
/// JS `Array.prototype.sort(compare)`, as V8 runs it: V8's TimSort, step for step, with a
/// comparator result of NaN read as 0. With a consistent comparator any stable sort agrees with JS;
/// with one that returns NaN or contradicts itself, this gives the order V8 gives, and never
/// panics.
pub fn sort<T>(items: &mut [T], mut compare: impl FnMut(&T, &T) -> f64) {
    let n = items.len();
    if n < 2 {
        return;
    }
    let mut order: Vec<usize> = (0..n).collect();
    {
        let mut cmp = |a: usize, b: usize| {
            let v = compare(&items[a], &items[b]);
            if v.is_nan() { 0.0 } else { v }
        };
        TimSort {
            cmp: &mut cmp,
            min_gallop: MIN_GALLOP,
            runs: Vec::new(),
        }
        .sort(&mut order);
    }
    let mut placed = vec![false; n];
    for start in 0..n {
        if placed[start] {
            continue;
        }
        let mut i = start;
        loop {
            placed[i] = true;
            let j = order[i];
            if j == start {
                break;
            }
            items.swap(i, j);
            i = j;
        }
    }
}

const MIN_GALLOP: usize = 7;

enum MergeEnd {
    Done,
    CopyLast,
}

struct TimSort<'a> {
    cmp: &'a mut dyn FnMut(usize, usize) -> f64,
    min_gallop: usize,
    runs: Vec<(usize, usize)>,
}

impl TimSort<'_> {
    fn lt(&mut self, a: usize, b: usize) -> bool {
        (self.cmp)(a, b) < 0.0
    }

    fn sort(&mut self, a: &mut [usize]) {
        let n = a.len();
        let min_run = {
            let (mut n, mut r) = (n, 0);
            while n >= 64 {
                r |= n & 1;
                n >>= 1;
            }
            n + r
        };
        let (mut low, mut remaining) = (0, n);
        while remaining != 0 {
            let mut run = self.count_run(a, low, low + remaining);
            if run < min_run {
                let forced = min_run.min(remaining);
                self.binary_insertion(a, low, low + run, low + forced);
                run = forced;
            }
            self.runs.push((low, run));
            self.merge_collapse(a);
            low += run;
            remaining -= run;
        }
        while self.runs.len() > 1 {
            let mut i = self.runs.len() - 2;
            if i > 0 && self.runs[i - 1].1 < self.runs[i + 1].1 {
                i -= 1;
            }
            self.merge_at(a, i);
        }
    }

    fn count_run(&mut self, a: &mut [usize], first: usize, high: usize) -> usize {
        let low = first + 1;
        if low == high {
            return 1;
        }
        let mut run = 2;
        let descending = self.lt(a[low], a[low - 1]);
        let mut previous = a[low];
        for &current in &a[low + 1..high] {
            let less = self.lt(current, previous);
            if descending != less {
                break;
            }
            previous = current;
            run += 1;
        }
        if descending {
            a[first..first + run].reverse();
        }
        run
    }

    fn binary_insertion(&mut self, a: &mut [usize], low: usize, start: usize, high: usize) {
        let start = if low == start { start + 1 } else { start };
        for at in start..high {
            let pivot = a[at];
            let (mut left, mut right) = (low, at);
            while left < right {
                let mid = left + ((right - left) >> 1);
                if self.lt(pivot, a[mid]) {
                    right = mid;
                } else {
                    left = mid + 1;
                }
            }
            a.copy_within(left..at, left + 1);
            a[left] = pivot;
        }
    }

    fn invariant(&self, n: usize) -> bool {
        n < 2 || self.runs[n - 2].1 > self.runs[n - 1].1 + self.runs[n].1
    }

    fn merge_collapse(&mut self, a: &mut [usize]) {
        while self.runs.len() > 1 {
            let mut n = self.runs.len() - 2;
            if !self.invariant(n + 1) || !self.invariant(n) {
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

    fn merge_at(&mut self, a: &mut [usize], i: usize) {
        let (base_a, len_a) = self.runs[i];
        let (base_b, len_b) = self.runs[i + 1];
        self.runs[i].1 = len_a + len_b;
        self.runs.remove(i + 1);
        let k = self.gallop_right(a, a[base_b], base_a, len_a, 0);
        let (base_a, len_a) = (base_a + k, len_a - k);
        if len_a == 0 {
            return;
        }
        let len_b = self.gallop_left(a, a[base_a + len_a - 1], base_b, len_b, len_b - 1);
        if len_b == 0 {
            return;
        }
        if len_a <= len_b {
            self.merge_low(a, base_a, len_a, base_b, len_b);
        } else {
            self.merge_high(a, base_a, len_a, base_b, len_b);
        }
    }

    fn gallop_left(
        &mut self,
        array: &[usize],
        key: usize,
        base: usize,
        length: usize,
        hint: usize,
    ) -> usize {
        let (mut last, mut offset) = (0, 1);
        let (mut lo, mut hi);
        if self.lt(array[base + hint], key) {
            let max = length - hint;
            while offset < max {
                if !self.lt(array[base + hint + offset], key) {
                    break;
                }
                last = offset;
                offset = (offset << 1) + 1;
            }
            offset = offset.min(max);
            lo = last + hint + 1;
            hi = offset + hint;
        } else {
            let max = hint + 1;
            while offset < max {
                if self.lt(array[base + hint - offset], key) {
                    break;
                }
                last = offset;
                offset = (offset << 1) + 1;
            }
            offset = offset.min(max);
            lo = hint + 1 - offset;
            hi = hint - last;
        }
        while lo < hi {
            let m = lo + ((hi - lo) >> 1);
            if self.lt(array[base + m], key) {
                lo = m + 1;
            } else {
                hi = m;
            }
        }
        hi
    }

    fn gallop_right(
        &mut self,
        array: &[usize],
        key: usize,
        base: usize,
        length: usize,
        hint: usize,
    ) -> usize {
        let (mut last, mut offset) = (0, 1);
        let (mut lo, mut hi);
        if self.lt(key, array[base + hint]) {
            let max = hint + 1;
            while offset < max {
                if !self.lt(key, array[base + hint - offset]) {
                    break;
                }
                last = offset;
                offset = (offset << 1) + 1;
            }
            offset = offset.min(max);
            lo = hint + 1 - offset;
            hi = hint - last;
        } else {
            let max = length - hint;
            while offset < max {
                if self.lt(key, array[base + hint + offset]) {
                    break;
                }
                last = offset;
                offset = (offset << 1) + 1;
            }
            offset = offset.min(max);
            lo = last + hint + 1;
            hi = offset + hint;
        }
        while lo < hi {
            let m = lo + ((hi - lo) >> 1);
            if self.lt(key, array[base + m]) {
                hi = m;
            } else {
                lo = m + 1;
            }
        }
        hi
    }

    fn merge_low(
        &mut self,
        a: &mut [usize],
        base_a: usize,
        len_a: usize,
        base_b: usize,
        len_b: usize,
    ) {
        let tmp: Vec<usize> = a[base_a..base_a + len_a].to_vec();
        let (mut len_a, mut len_b) = (len_a, len_b);
        let (mut dest, mut ct, mut cb) = (base_a, 0, base_b);
        a[dest] = a[cb];
        dest += 1;
        cb += 1;
        len_b -= 1;
        let end = 'merge: {
            if len_b == 0 {
                break 'merge MergeEnd::Done;
            }
            if len_a == 1 {
                break 'merge MergeEnd::CopyLast;
            }
            let mut min_gallop = self.min_gallop;
            loop {
                let (mut wins_a, mut wins_b) = (0, 0);
                loop {
                    if self.lt(a[cb], tmp[ct]) {
                        a[dest] = a[cb];
                        dest += 1;
                        cb += 1;
                        wins_b += 1;
                        len_b -= 1;
                        wins_a = 0;
                        if len_b == 0 {
                            break 'merge MergeEnd::Done;
                        }
                        if wins_b >= min_gallop {
                            break;
                        }
                    } else {
                        a[dest] = tmp[ct];
                        dest += 1;
                        ct += 1;
                        wins_a += 1;
                        len_a -= 1;
                        wins_b = 0;
                        if len_a == 1 {
                            break 'merge MergeEnd::CopyLast;
                        }
                        if wins_a >= min_gallop {
                            break;
                        }
                    }
                }
                min_gallop += 1;
                let mut first = true;
                while wins_a >= MIN_GALLOP || wins_b >= MIN_GALLOP || first {
                    first = false;
                    min_gallop = min_gallop.saturating_sub(1).max(1);
                    self.min_gallop = min_gallop;
                    wins_a = self.gallop_right(&tmp, a[cb], ct, len_a, 0);
                    if wins_a > 0 {
                        a[dest..dest + wins_a].copy_from_slice(&tmp[ct..ct + wins_a]);
                        dest += wins_a;
                        ct += wins_a;
                        len_a -= wins_a;
                        if len_a == 1 {
                            break 'merge MergeEnd::CopyLast;
                        }
                        if len_a == 0 {
                            break 'merge MergeEnd::Done;
                        }
                    }
                    a[dest] = a[cb];
                    dest += 1;
                    cb += 1;
                    len_b -= 1;
                    if len_b == 0 {
                        break 'merge MergeEnd::Done;
                    }
                    wins_b = self.gallop_left(a, tmp[ct], cb, len_b, 0);
                    if wins_b > 0 {
                        a.copy_within(cb..cb + wins_b, dest);
                        dest += wins_b;
                        cb += wins_b;
                        len_b -= wins_b;
                        if len_b == 0 {
                            break 'merge MergeEnd::Done;
                        }
                    }
                    a[dest] = tmp[ct];
                    dest += 1;
                    ct += 1;
                    len_a -= 1;
                    if len_a == 1 {
                        break 'merge MergeEnd::CopyLast;
                    }
                }
                min_gallop += 1;
                self.min_gallop = min_gallop;
            }
        };
        match end {
            MergeEnd::Done => a[dest..dest + len_a].copy_from_slice(&tmp[ct..ct + len_a]),
            MergeEnd::CopyLast => {
                a.copy_within(cb..cb + len_b, dest);
                a[dest + len_b] = tmp[ct];
            }
        }
    }

    fn merge_high(
        &mut self,
        a: &mut [usize],
        base_a: usize,
        len_a: usize,
        base_b: usize,
        len_b: usize,
    ) {
        let tmp: Vec<usize> = a[base_b..base_b + len_b].to_vec();
        let (mut len_a, mut len_b) = (len_a, len_b);
        let at = |i: isize| usize::try_from(i).unwrap_or(0);
        let mut dest = isize::try_from(base_b + len_b).unwrap_or(isize::MAX) - 1;
        let mut ct = isize::try_from(len_b).unwrap_or(isize::MAX) - 1;
        let mut ca = isize::try_from(base_a + len_a).unwrap_or(isize::MAX) - 1;
        let step = |n: usize| isize::try_from(n).unwrap_or(isize::MAX);
        a[at(dest)] = a[at(ca)];
        dest -= 1;
        ca -= 1;
        len_a -= 1;
        let end = 'merge: {
            if len_a == 0 {
                break 'merge MergeEnd::Done;
            }
            if len_b == 1 {
                break 'merge MergeEnd::CopyLast;
            }
            let mut min_gallop = self.min_gallop;
            loop {
                let (mut wins_a, mut wins_b) = (0, 0);
                loop {
                    if self.lt(tmp[at(ct)], a[at(ca)]) {
                        a[at(dest)] = a[at(ca)];
                        dest -= 1;
                        ca -= 1;
                        wins_a += 1;
                        len_a -= 1;
                        wins_b = 0;
                        if len_a == 0 {
                            break 'merge MergeEnd::Done;
                        }
                        if wins_a >= min_gallop {
                            break;
                        }
                    } else {
                        a[at(dest)] = tmp[at(ct)];
                        dest -= 1;
                        ct -= 1;
                        wins_b += 1;
                        len_b -= 1;
                        wins_a = 0;
                        if len_b == 1 {
                            break 'merge MergeEnd::CopyLast;
                        }
                        if wins_b >= min_gallop {
                            break;
                        }
                    }
                }
                min_gallop += 1;
                let mut first = true;
                while wins_a >= MIN_GALLOP || wins_b >= MIN_GALLOP || first {
                    first = false;
                    min_gallop = min_gallop.saturating_sub(1).max(1);
                    self.min_gallop = min_gallop;
                    let k = self.gallop_right(a, tmp[at(ct)], base_a, len_a, len_a - 1);
                    wins_a = len_a - k;
                    if wins_a > 0 {
                        dest -= step(wins_a);
                        ca -= step(wins_a);
                        a.copy_within(at(ca + 1)..at(ca + 1) + wins_a, at(dest + 1));
                        len_a -= wins_a;
                        if len_a == 0 {
                            break 'merge MergeEnd::Done;
                        }
                    }
                    a[at(dest)] = tmp[at(ct)];
                    dest -= 1;
                    ct -= 1;
                    len_b -= 1;
                    if len_b == 1 {
                        break 'merge MergeEnd::CopyLast;
                    }
                    let k = self.gallop_left(&tmp, a[at(ca)], 0, len_b, len_b - 1);
                    wins_b = len_b - k;
                    if wins_b > 0 {
                        dest -= step(wins_b);
                        ct -= step(wins_b);
                        let (to, from) = (at(dest + 1), at(ct + 1));
                        a[to..to + wins_b].copy_from_slice(&tmp[from..from + wins_b]);
                        len_b -= wins_b;
                        if len_b == 1 {
                            break 'merge MergeEnd::CopyLast;
                        }
                        if len_b == 0 {
                            break 'merge MergeEnd::Done;
                        }
                    }
                    a[at(dest)] = a[at(ca)];
                    dest -= 1;
                    ca -= 1;
                    len_a -= 1;
                    if len_a == 0 {
                        break 'merge MergeEnd::Done;
                    }
                }
                min_gallop += 1;
                self.min_gallop = min_gallop;
            }
        };
        match end {
            MergeEnd::Done => {
                if len_b > 0 {
                    let to = at(dest - (step(len_b) - 1));
                    a[to..to + len_b].copy_from_slice(&tmp[..len_b]);
                }
            }
            MergeEnd::CopyLast => {
                dest -= step(len_a);
                ca -= step(len_a);
                a.copy_within(at(ca + 1)..at(ca + 1) + len_a, at(dest + 1));
                a[at(dest)] = tmp[at(ct)];
            }
        }
    }
}
/// JS `Number.prototype.toString()` (what `${n}` and `String(n)` print): `1e+21`, `5e-324`,
/// `0` for `-0`, `NaN`, `Infinity`, and the shortest digits that read back as the same number
/// (the closest of them on a tie, as V8 picks). The digits come from serde_json's printer, several
/// times faster than `format!`.
#[allow(dead_code)]
pub fn number_to_string(x: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if x == 0.0 {
        return "0".into();
    }
    if x.fract() == 0.0 && x.abs() < 9007199254740992.0 {
        return (x as i64).to_string();
    }
    let json = serde_json::to_string(&x).unwrap_or_default();
    let (sign, json) = match json.strip_prefix('-') {
        Some(rest) => ("-", rest),
        None => ("", json.as_str()),
    };
    let (mantissa, exponent) = match json.find(['e', 'E']) {
        Some(i) => (&json[..i], json[i + 1..].parse::<i64>().unwrap_or(0)),
        None => (json, 0),
    };
    let (int, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let all = format!("{int}{frac}");
    let lead = all.len() - all.trim_start_matches('0').len();
    let digits = all[lead..].trim_end_matches('0');
    let k = digits.len() as i64;
    let n = int.len() as i64 - lead as i64 + exponent;
    let mut out = String::with_capacity(digits.len() + 8);
    out.push_str(sign);
    if k <= n && n <= 21 {
        out.push_str(digits);
        out.extend(std::iter::repeat_n('0', (n - k) as usize));
    } else if 0 < n && n <= 21 {
        out.push_str(&digits[..n as usize]);
        out.push('.');
        out.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        out.extend(std::iter::repeat_n('0', (-n) as usize));
        out.push_str(digits);
    } else {
        let e = n - 1;
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        out.push(if e < 0 { '-' } else { '+' });
        out.push_str(&e.abs().to_string());
    }
    out
}

/// JS `Math.round`: the nearest integer, halves toward positive infinity (`-2.5` gives `-2`,
/// where Rust's `round` gives `-3`), and `-0` for negatives that round to zero.
#[allow(dead_code)]
pub fn math_round(x: f64) -> f64 {
    if !x.is_finite() || x == x.trunc() {
        return x;
    }
    let floor = x.floor();
    let r = if x - floor >= 0.5 { floor + 1.0 } else { floor };
    if r == 0.0 && x < 0.0 { -0.0 } else { r }
}

#[cfg(test)]
mod js_number_tests {
    use super::*;

    #[test]
    fn prints_numbers_as_js_does() {
        for (x, js) in [
            (0.0, "0"),
            (-0.0, "0"),
            (1.0, "1"),
            (-7.5, "-7.5"),
            (0.1, "0.1"),
            (0.30000000000000004, "0.30000000000000004"),
            (1e21, "1e+21"),
            (123456789012345680000.0, "123456789012345680000"),
            (1e-7, "1e-7"),
            (0.000001, "0.000001"),
            (5e-324, "5e-324"),
            (1.7976931348623157e308, "1.7976931348623157e+308"),
            (2.5e-7, "2.5e-7"),
            (9007199254740993.0, "9007199254740992"),
            (-123456789.0, "-123456789"),
            (1e300, "1e+300"),
            (153596401214599.62, "153596401214599.62"),
            (-25.728225708007812, "-25.728225708007812"),
            (f64::NAN, "NaN"),
            (f64::NEG_INFINITY, "-Infinity"),
        ] {
            assert_eq!(number_to_string(x), js, "{x:?}");
        }
    }

    #[test]
    fn rounds_as_math_round() {
        for (x, js) in [
            (2.5, 3.0),
            (-2.5, -2.0),
            (-2.6, -3.0),
            (0.49999999999999994, 0.0),
            (1.5, 2.0),
            (-0.4, -0.0),
            (4503599627370495.5, 4503599627370496.0),
            (-7.0, -7.0),
        ] {
            let r = math_round(x);
            assert_eq!(r.to_bits(), f64::to_bits(js), "{x}: {r}");
        }
    }
}
