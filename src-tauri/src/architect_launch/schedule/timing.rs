use super::{invalid, Result};
use chrono::{DateTime, Datelike, Days, Local, NaiveDate, NaiveDateTime, TimeDelta, TimeZone};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Repeat {
    Once,
    Hourly { hours: u32 },
    Daily,
    Weekly { weekdays: Vec<u32> },
    Monthly,
}

fn valid_weekdays(weekdays: &[u32], first: NaiveDate) -> bool {
    weekdays.len() <= 7
        && weekdays.iter().all(|day| *day <= 6)
        && weekdays.contains(&first.weekday().num_days_from_monday())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct TimingInput {
    first_at_ms: i64,
    repeat: Repeat,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Timing {
    pub first_at_ms: i64,
    calendar: NaiveDateTime,
    repeat: Repeat,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    next_calendar: Option<(i64, NaiveDate)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    claimed_calendar: Option<(i64, NaiveDate)>,
}

impl TimingInput {
    pub(super) fn validate(self, now: i64) -> Result<Timing> {
        let first = DateTime::from_timestamp_millis(self.first_at_ms)
            .filter(|first| first.timestamp_millis() > now && first.year() <= 9999)
            .ok_or_else(|| invalid("INVALID_SCHEDULE_DATE", "firstAtMs"))?
            .with_timezone(&Local);
        match &self.repeat {
            Repeat::Hourly { hours }
                if *hours == 0
                    || DateTime::from_timestamp_millis(
                        self.first_at_ms + i64::from(*hours) * 3_600_000,
                    )
                    .is_none() =>
            {
                return Err(invalid("INVALID_SCHEDULE_INTERVAL", "hours"))
            }
            Repeat::Weekly { weekdays } if !valid_weekdays(weekdays, first.date_naive()) => {
                return Err(invalid("INVALID_SCHEDULE_WEEKDAYS", "weekdays"))
            }
            _ => {}
        }
        Ok(Timing {
            first_at_ms: self.first_at_ms,
            calendar: first.naive_local(),
            repeat: self.repeat,
            next_calendar: None,
            claimed_calendar: None,
        })
    }
}

impl Timing {
    pub(super) fn is_usable(&self) -> bool {
        DateTime::from_timestamp_millis(self.first_at_ms).is_some()
            && match &self.repeat {
                Repeat::Hourly { hours } => *hours > 0,
                Repeat::Weekly { weekdays } => valid_weekdays(weekdays, self.calendar.date()),
                _ => true,
            }
    }

    pub(super) fn rebase(&self, next: i64, tz: &impl TimeZone) -> Option<i64> {
        if next == self.first_at_ms || !self.is_calendar() {
            return Some(next);
        }
        let date = [self.next_calendar, self.claimed_calendar]
            .into_iter()
            .flatten()
            .find_map(|(instant, date)| (instant == next).then_some(date))
            .or_else(|| {
                // Older profiles only have a UTC deadline. Recover its date by
                // rounding to the nearest recurrence at the original wall time.
                let days = (i128::from(next) - i128::from(self.first_at_ms) + 43_200_000)
                    .div_euclid(86_400_000);
                self.calendar
                    .date()
                    .checked_add_signed(TimeDelta::try_days(i64::try_from(days).ok()?)?)
            })?;
        self.calendar_at(date, i64::MIN, tz, true)
    }

    pub(super) fn remember_calendar(
        &mut self,
        next: Option<i64>,
        claimed: Option<i64>,
        tz: &impl TimeZone,
    ) {
        if !self.is_calendar() {
            return;
        }
        let dated = |value: i64| {
            if value == self.first_at_ms {
                return Some((value, self.calendar.date()));
            }
            tz.timestamp_millis_opt(value)
                .single()
                .map(|local| (value, local.date_naive()))
        };
        self.next_calendar = next.and_then(dated);
        self.claimed_calendar = claimed.and_then(dated);
    }

    fn is_calendar(&self) -> bool {
        matches!(
            self.repeat,
            Repeat::Daily | Repeat::Weekly { .. } | Repeat::Monthly
        )
    }

    /// Return the most recent due occurrence and the first future occurrence.
    pub(super) fn due(&self, next: i64, now: i64, tz: &impl TimeZone) -> (i64, Option<i64>) {
        match self.repeat {
            Repeat::Once => (next, None),
            Repeat::Hourly { hours } => {
                let step = i64::from(hours) * 3_600_000;
                let due = now - (now - next) % step;
                (
                    due,
                    due.checked_add(step)
                        .filter(|future| DateTime::from_timestamp_millis(*future).is_some()),
                )
            }
            _ => {
                let date = tz
                    .timestamp_millis_opt(now)
                    .single()
                    .expect("system clock is representable")
                    .date_naive();
                let last = self
                    .calendar_at(date, now, tz, false)
                    .unwrap_or(next)
                    .max(next);
                (last, self.calendar_at(date, now, tz, true))
            }
        }
    }

    fn calendar_at(
        &self,
        mut date: NaiveDate,
        now: i64,
        tz: &impl TimeZone,
        forward: bool,
    ) -> Option<i64> {
        loop {
            if date < self.calendar.date() {
                if !forward {
                    return None;
                }
                date = self.calendar.date();
            }
            let matches = match &self.repeat {
                Repeat::Monthly => date.day() == self.calendar.day(),
                Repeat::Weekly { weekdays } => {
                    weekdays.contains(&date.weekday().num_days_from_monday())
                }
                Repeat::Daily => true,
                _ => return None,
            };
            if matches {
                let time = if date == self.calendar.date() {
                    Some(self.first_at_ms)
                } else {
                    local_occurrence(tz, date.and_time(self.calendar.time()))
                };
                if let Some(time) = time.filter(|time| (*time > now) == forward) {
                    return Some(time);
                }
            }
            date = if forward {
                date.checked_add_days(Days::new(1))?
            } else {
                date.checked_sub_days(Days::new(1))?
            };
        }
    }
}

// A folded hour fires once. A skipped wall time moves to the first valid minute
// on the same day. If a time-zone change skips the entire date, skip that date.
fn local_occurrence(tz: &impl TimeZone, mut local: NaiveDateTime) -> Option<i64> {
    let date = local.date();
    while local.date() == date {
        if let Some(value) = tz.from_local_datetime(&local).earliest() {
            return Some(value.timestamp_millis());
        }
        local = local.checked_add_signed(TimeDelta::minutes(1))?;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;

    fn at(year: i32, month: u32, day: u32) -> i64 {
        Utc.with_ymd_and_hms(year, month, day, 9, 0, 0)
            .unwrap()
            .timestamp_millis()
    }

    fn timing(first: i64, repeat: Repeat) -> Timing {
        Timing {
            first_at_ms: first,
            calendar: DateTime::from_timestamp_millis(first).unwrap().naive_utc(),
            repeat,
            next_calendar: None,
            claimed_calendar: None,
        }
    }

    #[test]
    fn hourly_schedule_requires_a_representable_second_occurrence() {
        let first = at(2032, 1, 5);
        let max_hours = ((DateTime::<Utc>::MAX_UTC.timestamp_millis() - first) / 3_600_000) as u32;
        let input = |hours| TimingInput {
            first_at_ms: first,
            repeat: Repeat::Hourly { hours },
        };
        assert!(input(max_hours).validate(first - 1).is_ok());
        assert!(input(max_hours + 1).validate(first - 1).is_err());
    }

    #[test]
    fn changes_the_utc_deadline_without_repeating_the_local_date_after_a_zone_change() {
        use chrono::FixedOffset;
        let first = at(2032, 1, 5);
        let old_next = at(2032, 1, 6);
        let mut daily = timing(first, Repeat::Daily);
        let west = FixedOffset::west_opt(8 * 3600).unwrap();
        let east = FixedOffset::east_opt(14 * 3600).unwrap();
        let rebased = old_next + 8 * 3_600_000;
        assert_eq!(daily.rebase(old_next, &west), Some(rebased));
        let (due, future) = daily.due(rebased, rebased, &west);
        assert_eq!(due, rebased);
        daily.remember_calendar(future, Some(due), &west);
        let future = future.unwrap();
        assert_eq!(
            daily.rebase(future, &east),
            Some(at(2032, 1, 7) - 14 * 3_600_000)
        );
        // A cancelled or suspended launch restores the original claimed slot.
        assert_eq!(
            daily.rebase(due, &east),
            Some(at(2032, 1, 6) - 14 * 3_600_000)
        );
    }

    #[test]
    fn calendar_recurrence_coalesces_and_skips_missing_month_days() {
        let first = at(2032, 1, 31);
        let monthly = timing(first, Repeat::Monthly);
        assert_eq!(
            monthly.due(first, at(2032, 3, 2), &Utc),
            (first, Some(at(2032, 3, 31)))
        );
        assert_eq!(
            monthly.due(first, at(2032, 4, 1), &Utc),
            (at(2032, 3, 31), Some(at(2032, 5, 31)))
        );

        let first = at(2032, 1, 5);
        let weekly = timing(
            first,
            Repeat::Weekly {
                weekdays: vec![0, 3],
            },
        );
        assert_eq!(
            weekly.due(first, at(2032, 1, 12) - 1, &Utc),
            (at(2032, 1, 8), Some(at(2032, 1, 12)))
        );
        let daily = timing(first, Repeat::Daily);
        assert_eq!(
            daily.due(first, at(2032, 1, 10) - 1, &Utc),
            (at(2032, 1, 9), Some(at(2032, 1, 10)))
        );
        assert_eq!(
            timing(first, Repeat::Once).due(first, at(2032, 1, 10), &Utc),
            (first, None)
        );
    }
}
