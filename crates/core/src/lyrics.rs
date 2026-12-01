//! Synced lyrics in the LRC format.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Line {
    /// Milliseconds from the start of the song.
    pub t: u64,
    pub text: String,
}

/// Lines in time order from LRC text such as `[01:02.34] words`.
///
/// A line may carry several stamps (a repeated chorus), word-timing tags like
/// `<00:01.20>` are dropped, header tags like `[ar:Artist]` are skipped, and
/// `[offset:+500]` shifts everything 500 ms earlier, as the format defines.
#[must_use]
pub fn parse_lrc(lrc: &str) -> Vec<Line> {
    let mut offset_ms: i64 = 0;
    let mut lines = Vec::new();
    for raw in lrc.lines() {
        let mut rest = raw.trim_start();
        let mut stamps = Vec::new();
        while let Some(tag) = rest.strip_prefix('[') {
            let Some((inside, after)) = tag.split_once(']') else { break };
            if let Some(ms) = stamp(inside) {
                stamps.push(ms);
            } else if let Some(value) = inside.strip_prefix("offset:") {
                offset_ms = value.trim().parse().unwrap_or(0);
            }
            rest = after;
        }
        if stamps.is_empty() {
            continue;
        }
        let text = strip_word_tags(rest).trim().to_owned();
        for ms in stamps {
            lines.push(Line { t: u64::try_from(ms as i64 - offset_ms).unwrap_or(0), text: text.clone() });
        }
    }
    lines.sort_by_key(|line| line.t);
    lines
}

/// `mm:ss`, `mm:ss.x`, `mm:ss.xx` or `mm:ss.xxx` in milliseconds.
fn stamp(inside: &str) -> Option<u64> {
    let (minutes, seconds) = inside.split_once(':')?;
    let minutes: u64 = minutes.parse().ok()?;
    let (whole, fraction) = seconds.split_once('.').unwrap_or((seconds, ""));
    let whole: u64 = whole.parse().ok()?;
    if whole >= 60 && !fraction.is_empty() {
        return None;
    }
    let millis = if fraction.is_empty() {
        0
    } else if fraction.bytes().all(|b| b.is_ascii_digit()) {
        // ".5" is half a second and ".05" is 50 ms: read it as a decimal fraction.
        let digits: String = fraction.chars().chain("000".chars()).take(3).collect();
        digits.parse().ok()?
    } else {
        return None;
    };
    Some(minutes * 60_000 + whole * 1000 + millis)
}

fn strip_word_tags(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut skipping = false;
    for c in text.chars() {
        match c {
            '<' => skipping = true,
            '>' if skipping => skipping = false,
            _ if !skipping => out.push(c),
            _ => {}
        }
    }
    out
}

/// The line being sung at `at_ms`, if one has started.
#[must_use]
pub fn current(lines: &[Line], at_ms: u64) -> Option<usize> {
    lines.partition_point(|line| line.t <= at_ms).checked_sub(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_timed_lines() {
        let lines = parse_lrc("[00:01.50] one\n[00:03.00]two\n");
        assert_eq!(lines, vec![Line { t: 1500, text: "one".into() }, Line { t: 3000, text: "two".into() }]);
    }

    #[test]
    fn fractions_read_as_decimals() {
        assert_eq!(stamp("00:01.5"), Some(1500));
        assert_eq!(stamp("00:01.05"), Some(1050));
        assert_eq!(stamp("00:01.005"), Some(1005));
        assert_eq!(stamp("00:01"), Some(1000));
        assert_eq!(stamp("10:00.00"), Some(600_000));
    }

    #[test]
    fn a_line_with_several_stamps_repeats() {
        let lines = parse_lrc("[00:10.00][00:50.00]chorus\n[00:20.00]verse");
        let times: Vec<_> = lines.iter().map(|l| (l.t, l.text.as_str())).collect();
        assert_eq!(times, vec![(10_000, "chorus"), (20_000, "verse"), (50_000, "chorus")]);
    }

    #[test]
    fn header_tags_and_prose_are_skipped() {
        let lines = parse_lrc("[ar:Someone]\n[ti:Song]\nnot a lyric\n[00:01.00]real");
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].text, "real");
    }

    #[test]
    fn word_timing_tags_are_dropped() {
        let lines = parse_lrc("[00:01.00]<00:01.00>hel<00:01.40>lo <00:01.80>there");
        assert_eq!(lines[0].text, "hello there");
    }

    #[test]
    fn an_empty_line_is_an_instrumental_break() {
        let lines = parse_lrc("[00:05.00]\n[00:09.00]sung");
        assert_eq!(lines[0], Line { t: 5000, text: String::new() });
    }

    #[test]
    fn the_offset_tag_moves_lines_earlier() {
        let lines = parse_lrc("[offset:+500]\n[00:02.00]x");
        assert_eq!(lines[0].t, 1500);
        let lines = parse_lrc("[offset:-500]\n[00:02.00]x");
        assert_eq!(lines[0].t, 2500);
    }

    #[test]
    fn an_offset_cannot_push_a_line_before_zero() {
        assert_eq!(parse_lrc("[offset:+9000]\n[00:02.00]x")[0].t, 0);
    }

    #[test]
    fn windows_line_endings_are_fine() {
        assert_eq!(parse_lrc("[00:01.00]a\r\n[00:02.00]b\r\n").len(), 2);
    }

    #[test]
    fn garbage_stamps_are_not_lines() {
        assert!(parse_lrc("[xx:yy]nope\n[1:2:3]nope\n[00:75.00]nope").is_empty());
    }

    #[test]
    fn finds_the_line_being_sung() {
        let lines = parse_lrc("[00:01.00]a\n[00:03.00]b");
        assert_eq!(current(&lines, 0), None);
        assert_eq!(current(&lines, 1000), Some(0));
        assert_eq!(current(&lines, 2999), Some(0));
        assert_eq!(current(&lines, 3000), Some(1));
        assert_eq!(current(&lines, 999_999), Some(1));
        assert_eq!(current(&[], 5), None);
    }
}
