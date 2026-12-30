//! Recurrence rules, adapted from Macro Desktop's local scheduler
//! (`src-tauri/src/architect_launch/schedule/timing.rs`). The time zone is
//! stored with the schedule instead of being read from the machine.
use chrono::{DateTime, Datelike, Days, NaiveDate, NaiveDateTime, TimeZone};
use chrono_tz::{GapInfo, Tz};
use serde::{Deserialize, Serialize};

const HOUR_MS: i64 = 3_600_000;

/// How often a schedule repeats after its first departure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Repeat {
    /// Only the first departure.
    Once,
    /// Every given number of elapsed hours, regardless of the wall clock.
    Hourly {
        /// Hours between two departures.
        hours: u32,
    },
    /// Every day at the same wall time.
    Daily,
    /// On the given days at the same wall time.
    Weekly {
        /// Days from Monday (0) to Sunday (6), including the first one.
        weekdays: Vec<u32>,
    },
    /// On the same day of the month. Months without that day are skipped.
    Monthly,
}

/// Why a schedule cannot be created or read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum TimingError {
    /// The first departure is in the past or cannot be represented.
    #[error("The first departure must be a valid future date")]
    Date,
    /// The time zone is not an IANA name.
    #[error("The time zone must be an IANA name")]
    TimeZone,
    /// The interval is zero or too long.
    #[error("The interval in hours is invalid")]
    Interval,
    /// The weekdays are invalid or exclude the first departure.
    #[error("The weekdays must include the first departure")]
    Weekdays,
}

impl TimingError {
    /// Stable code, shared with the Desktop scheduler where it has one.
    pub fn code(self) -> &'static str {
        match self {
            Self::Date => "INVALID_SCHEDULE_DATE",
            Self::TimeZone => "INVALID_SCHEDULE_TIME_ZONE",
            Self::Interval => "INVALID_SCHEDULE_INTERVAL",
            Self::Weekdays => "INVALID_SCHEDULE_WEEKDAYS",
        }
    }
}

/// Choices made on the user's machine when scheduling.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimingInput {
    /// First departure, in milliseconds since the Unix epoch.
    pub first_at_ms: i64,
    /// IANA time zone of the user's machine, such as `Europe/Paris`.
    pub time_zone: String,
    /// Recurrence.
    pub repeat: Repeat,
}

#[derive(Clone, Serialize, Deserialize)]
struct StoredTiming {
    first_at_ms: i64,
    calendar: NaiveDateTime,
    time_zone: Tz,
    repeat: Repeat,
}

/// Validated recurrence in a fixed time zone. Reading an invalid one fails.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "StoredTiming", into = "StoredTiming")]
pub struct Timing {
    first_at_ms: i64,
    // Kept so that a later change to the zone's rules preserves the wall time.
    calendar: NaiveDateTime,
    time_zone: Tz,
    repeat: Repeat,
}

impl TryFrom<StoredTiming> for Timing {
    type Error = TimingError;

    fn try_from(stored: StoredTiming) -> Result<Self, TimingError> {
        let StoredTiming {
            first_at_ms,
            calendar,
            time_zone,
            repeat,
        } = stored;
        if DateTime::from_timestamp_millis(first_at_ms).is_none_or(|first| first.year() > 9999) {
            return Err(TimingError::Date);
        }
        match &repeat {
            Repeat::Hourly { hours }
                if *hours == 0
                    || DateTime::from_timestamp_millis(
                        first_at_ms + i64::from(*hours) * HOUR_MS,
                    )
                    .is_none() =>
            {
                return Err(TimingError::Interval)
            }
            Repeat::Weekly { weekdays }
                if weekdays.len() > 7
                    || weekdays.iter().any(|day| *day > 6)
                    || !weekdays.contains(&calendar.weekday().num_days_from_monday()) =>
            {
                return Err(TimingError::Weekdays)
            }
            _ => {}
        }
        Ok(Self {
            first_at_ms,
            calendar,
            time_zone,
            repeat,
        })
    }
}

impl From<Timing> for StoredTiming {
    fn from(timing: Timing) -> Self {
        Self {
            first_at_ms: timing.first_at_ms,
            calendar: timing.calendar,
            time_zone: timing.time_zone,
            repeat: timing.repeat,
        }
    }
}

impl TimingInput {
    /// Fix the wall time in the user's zone. In a repeated hour, the first
    /// departure moves to the first occurrence. Refuse it unless it is then
    /// after `now_ms`.
    pub fn validate(self, now_ms: i64) -> Result<Timing, TimingError> {
        let time_zone: Tz = self.time_zone.parse().map_err(|_| TimingError::TimeZone)?;
        let calendar = DateTime::from_timestamp_millis(self.first_at_ms)
            .ok_or(TimingError::Date)?
            .with_timezone(&time_zone)
            .naive_local();
        let first_at_ms = time_zone
            .from_local_datetime(&calendar)
            .earliest()
            .map(|first| first.timestamp_millis())
            .filter(|first| *first > now_ms)
            .ok_or(TimingError::Date)?;
        StoredTiming {
            first_at_ms,
            calendar,
            time_zone,
            repeat: self.repeat,
        }
        .try_into()
    }
}

impl Timing {
    /// IANA name of the zone fixed when the schedule was created.
    pub fn time_zone(&self) -> &'static str {
        self.time_zone.name()
    }

    /// Recurrence approved by the author, independent of the next deadline.
    pub fn repeat(&self) -> &Repeat {
        &self.repeat
    }

    /// First deadline strictly after the last handled one, or the very first.
    pub fn next_after(&self, handled_ms: Option<i64>) -> Option<i64> {
        let Some(after) = handled_ms.filter(|after| *after >= self.first_at_ms) else {
            return Some(self.first_at_ms);
        };
        match &self.repeat {
            Repeat::Once => None,
            Repeat::Hourly { hours } => {
                let step = i64::from(*hours) * HOUR_MS;
                let next = after
                    .checked_sub((after - self.first_at_ms) % step)?
                    .checked_add(step)?;
                DateTime::from_timestamp_millis(next).map(|_| next)
            }
            _ => self.search(after, true),
        }
    }

    /// Most recent deadline at or before `now_ms`.
    pub fn latest_through(&self, now_ms: i64) -> Option<i64> {
        if now_ms < self.first_at_ms {
            return None;
        }
        match &self.repeat {
            Repeat::Once => Some(self.first_at_ms),
            Repeat::Hourly { hours } => {
                Some(now_ms - (now_ms - self.first_at_ms) % (i64::from(*hours) * HOUR_MS))
            }
            _ => self.search(now_ms, false),
        }
    }

    /// Nearest calendar deadline after `instant`, or at or before it.
    fn search(&self, instant: i64, forward: bool) -> Option<i64> {
        let mut date = DateTime::from_timestamp_millis(instant)?
            .with_timezone(&self.time_zone)
            .date_naive();
        loop {
            if date < self.calendar.date() {
                if !forward {
                    return None;
                }
                date = self.calendar.date();
            }
            if let Some(deadline) = self
                .deadline_on(date)
                .filter(|deadline| (*deadline > instant) == forward)
            {
                return Some(deadline);
            }
            date = if forward {
                date.checked_add_days(Days::new(1))?
            } else {
                date.checked_sub_days(Days::new(1))?
            };
        }
    }

    fn deadline_on(&self, date: NaiveDate) -> Option<i64> {
        let matches = match &self.repeat {
            Repeat::Monthly => date.day() == self.calendar.day(),
            Repeat::Weekly { weekdays } => {
                weekdays.contains(&date.weekday().num_days_from_monday())
            }
            _ => true,
        };
        if !matches {
            return None;
        }
        if date == self.calendar.date() {
            return Some(self.first_at_ms);
        }
        // A repeated hour counts once. A skipped time moves to the first valid
        // instant that follows, even when that is midnight of the next day.
        let local = date.and_time(self.calendar.time());
        self.time_zone
            .from_local_datetime(&local)
            .earliest()
            .or_else(|| GapInfo::new(&local, &self.time_zone)?.end)
            .map(|instant| instant.timestamp_millis())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at(text: &str) -> i64 {
        text.parse::<DateTime<chrono::Utc>>()
            .unwrap()
            .timestamp_millis()
    }

    fn timing(first: &str, zone: &str, repeat: Repeat) -> Timing {
        let input = TimingInput {
            first_at_ms: at(first),
            time_zone: zone.into(),
            repeat,
        };
        input.validate(at(first) - 1).unwrap()
    }

    fn following(timing: &Timing, count: usize) -> Vec<i64> {
        let mut deadlines = vec![timing.next_after(None).unwrap()];
        while deadlines.len() < count {
            let next = timing.next_after(deadlines.last().copied()).unwrap();
            assert_eq!(timing.latest_through(next), Some(next));
            assert_eq!(timing.latest_through(next - 1), deadlines.last().copied());
            deadlines.push(next);
        }
        deadlines
    }

    #[test]
    fn eight_in_paris_follows_both_clock_changes_and_utc_does_not() {
        for (first, expected) in [
            (
                "2027-03-27T07:00:00Z",
                ["2027-03-28T06:00:00Z", "2027-03-29T06:00:00Z"],
            ),
            (
                "2027-10-30T06:00:00Z",
                ["2027-10-31T07:00:00Z", "2027-11-01T07:00:00Z"],
            ),
        ] {
            let paris = timing(first, "Europe/Paris", Repeat::Daily);
            assert_eq!(following(&paris, 3)[1..], expected.map(at));
            let utc = timing(first, "UTC", Repeat::Daily);
            let day = 24 * HOUR_MS;
            assert_eq!(
                following(&utc, 3)[1..],
                [at(first) + day, at(first) + 2 * day]
            );
        }
    }

    #[test]
    fn a_missing_time_moves_to_the_first_valid_instant() {
        // 02:30:45 does not exist on 28 March 2027 in Paris. 03:00:00 follows.
        let paris = timing("2027-03-27T01:30:45Z", "Europe/Paris", Repeat::Daily);
        assert_eq!(
            following(&paris, 3)[1..],
            [at("2027-03-28T01:00:00Z"), at("2027-03-29T00:30:45Z")]
        );
        // In Nuuk the clocks jump from 23:00 to midnight on the next day.
        let nuuk = timing("2027-03-27T01:30:00Z", "America/Nuuk", Repeat::Daily);
        assert_eq!(
            following(&nuuk, 3)[1..],
            [at("2027-03-28T01:00:00Z"), at("2027-03-29T00:30:00Z")]
        );
    }

    #[test]
    fn a_repeated_time_counts_once() {
        // 02:30 happens at 00:30 and 01:30 UTC on 31 October 2027 in Paris.
        let paris = timing("2027-10-30T00:30:00Z", "Europe/Paris", Repeat::Daily);
        assert_eq!(
            following(&paris, 3)[1..],
            [at("2027-10-31T00:30:00Z"), at("2027-11-01T01:30:00Z")]
        );
        assert_eq!(
            paris.latest_through(at("2027-10-31T01:30:00Z")),
            Some(at("2027-10-31T00:30:00Z"))
        );
    }

    #[test]
    fn a_first_departure_in_a_repeated_hour_uses_the_first_occurrence() {
        let earliest = at("2027-10-31T00:30:00Z");
        for repeat in [Repeat::Once, Repeat::Daily, Repeat::Hourly { hours: 24 }] {
            for first_at_ms in [earliest, earliest + HOUR_MS] {
                let input = TimingInput {
                    first_at_ms,
                    time_zone: "Europe/Paris".into(),
                    repeat: repeat.clone(),
                };
                let timing = input.clone().validate(earliest - 1).unwrap();
                assert_eq!(timing.next_after(None), Some(earliest));
                assert_eq!(timing.latest_through(earliest), Some(earliest));
                // Between the two, the agreed departure has already passed.
                assert_eq!(input.validate(earliest), Err(TimingError::Date));
            }
        }
    }

    #[test]
    fn hourly_counts_elapsed_hours_across_a_clock_change() {
        let hourly = timing(
            "2027-03-27T23:00:00Z",
            "Europe/Paris",
            Repeat::Hourly { hours: 2 },
        );
        assert_eq!(
            following(&hourly, 3)[1..],
            [at("2027-03-28T01:00:00Z"), at("2027-03-28T03:00:00Z")]
        );
    }

    #[test]
    fn weekly_monthly_and_single_schedules_skip_other_days() {
        // Monday 5 January 2032, then Thursday and Monday.
        let weekdays = vec![0, 3];
        let weekly = timing("2032-01-05T09:00:00Z", "UTC", Repeat::Weekly { weekdays });
        assert_eq!(
            following(&weekly, 3)[1..],
            [at("2032-01-08T09:00:00Z"), at("2032-01-12T09:00:00Z")]
        );
        let monthly = timing("2032-01-31T09:00:00Z", "UTC", Repeat::Monthly);
        assert_eq!(
            following(&monthly, 3)[1..],
            [at("2032-03-31T09:00:00Z"), at("2032-05-31T09:00:00Z")]
        );
        let once = timing("2032-01-05T09:00:00Z", "UTC", Repeat::Once);
        assert_eq!(once.next_after(Some(at("2032-01-05T09:00:00Z"))), None);
    }

    #[test]
    fn invalid_schedules_are_refused_when_created_and_when_read() {
        let first = at("2032-01-05T09:00:00Z");
        let check = |zone: &str, repeat, now| {
            let input = TimingInput {
                first_at_ms: first,
                time_zone: zone.into(),
                repeat,
            };
            input.validate(now).map(|_| ()).unwrap_err()
        };
        assert_eq!(check("UTC", Repeat::Daily, first), TimingError::Date);
        for zone in ["", "Local", "+01:00", "Europe/Nowhere"] {
            assert_eq!(check(zone, Repeat::Daily, 0), TimingError::TimeZone);
        }
        for hours in [0, u32::MAX] {
            assert_eq!(
                check("UTC", Repeat::Hourly { hours }, 0),
                TimingError::Interval
            );
        }
        for weekdays in [vec![], vec![1], vec![0, 7]] {
            assert_eq!(
                check("UTC", Repeat::Weekly { weekdays }, 0),
                TimingError::Weekdays
            );
        }

        let valid = timing("2032-01-05T09:00:00Z", "Europe/Paris", Repeat::Daily);
        let stored = serde_json::to_value(&valid).unwrap();
        assert_eq!(stored["time_zone"], "Europe/Paris");
        assert_eq!(
            serde_json::from_value::<Timing>(stored.clone()).unwrap(),
            valid
        );
        let mut zero = stored.clone();
        zero["repeat"] = json!({"kind": "hourly", "hours": 0});
        // A Desktop row has no zone. Never guess one from the server.
        let mut desktop = stored;
        desktop.as_object_mut().unwrap().remove("time_zone");
        for invalid in [zero, desktop] {
            assert!(serde_json::from_value::<Timing>(invalid).is_err());
        }
    }
}
