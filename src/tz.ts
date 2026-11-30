/**
 * Timezone resolution shared by the iCalendar (Apple/CalDAV) and Microsoft Graph
 * adapters. Both receive local wall-clock times labelled with a zone id that may
 * be an IANA name or a Windows/Exchange zone name; this turns that into a UTC
 * offset via the platform `Intl` database, never throwing on an unknown zone.
 */

/** Windows/Exchange zone id → IANA name, after CLDR's windowsZones table (its
 *  `territory="001"` rows). Outlook/Exchange emit these instead of IANA names;
 *  anything not listed falls through to a Windows display name, then to a
 *  direct `Intl` lookup, then to the `(UTC±HH:MM)` prefix of a display name. */
const WINDOWS_TO_IANA: Record<string, string> = {
  'Dateline Standard Time': 'Etc/GMT+12',
  'UTC-11': 'Etc/GMT+11',
  'Hawaiian Standard Time': 'Pacific/Honolulu',
  'Alaskan Standard Time': 'America/Anchorage',
  'Pacific Standard Time': 'America/Los_Angeles',
  'Pacific Standard Time (Mexico)': 'America/Tijuana',
  'US Mountain Standard Time': 'America/Phoenix',
  'Mountain Standard Time': 'America/Denver',
  // CLDR: Mazatlan. Chihuahua left this zone (UTC-7) for UTC-6 in 2022.
  'Mountain Standard Time (Mexico)': 'America/Mazatlan',
  'Central Standard Time': 'America/Chicago',
  'Central Standard Time (Mexico)': 'America/Mexico_City',
  'Canada Central Standard Time': 'America/Regina',
  'Central America Standard Time': 'America/Guatemala',
  'Eastern Standard Time': 'America/New_York',
  'Eastern Standard Time (Mexico)': 'America/Cancun',
  'US Eastern Standard Time': 'America/Indiana/Indianapolis',
  'SA Pacific Standard Time': 'America/Bogota',
  'Atlantic Standard Time': 'America/Halifax',
  'Newfoundland Standard Time': 'America/St_Johns',
  'E. South America Standard Time': 'America/Sao_Paulo',
  'Argentina Standard Time': 'America/Argentina/Buenos_Aires',
  UTC: 'Etc/UTC',
  'GMT Standard Time': 'Europe/London',
  'Greenwich Standard Time': 'Atlantic/Reykjavik',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Central Europe Standard Time': 'Europe/Budapest',
  'Romance Standard Time': 'Europe/Paris',
  'Central European Standard Time': 'Europe/Warsaw',
  'W. Central Africa Standard Time': 'Africa/Lagos',
  'GTB Standard Time': 'Europe/Bucharest',
  'E. Europe Standard Time': 'Europe/Chisinau',
  'South Africa Standard Time': 'Africa/Johannesburg',
  'FLE Standard Time': 'Europe/Kiev',
  'Israel Standard Time': 'Asia/Jerusalem',
  'Arabic Standard Time': 'Asia/Baghdad',
  'Arab Standard Time': 'Asia/Riyadh',
  'Russian Standard Time': 'Europe/Moscow',
  'Iran Standard Time': 'Asia/Tehran',
  'Arabian Standard Time': 'Asia/Dubai',
  'India Standard Time': 'Asia/Kolkata',
  // CLDR: Bishkek. Almaty left this zone (UTC+6) for UTC+5 in 2024.
  'Central Asia Standard Time': 'Asia/Bishkek',
  'China Standard Time': 'Asia/Shanghai',
  'Singapore Standard Time': 'Asia/Singapore',
  'SE Asia Standard Time': 'Asia/Bangkok',
  'Myanmar Standard Time': 'Asia/Yangon',
  'Bangladesh Standard Time': 'Asia/Dhaka',
  'Nepal Standard Time': 'Asia/Kathmandu',
  'Sri Lanka Standard Time': 'Asia/Colombo',
  'Pakistan Standard Time': 'Asia/Karachi',
  'Afghanistan Standard Time': 'Asia/Kabul',
  'Azerbaijan Standard Time': 'Asia/Baku',
  'Caucasus Standard Time': 'Asia/Yerevan',
  'Georgian Standard Time': 'Asia/Tbilisi',
  'Turkey Standard Time': 'Europe/Istanbul',
  'Egypt Standard Time': 'Africa/Cairo',
  'Morocco Standard Time': 'Africa/Casablanca',
  'E. Africa Standard Time': 'Africa/Nairobi',
  'Taipei Standard Time': 'Asia/Taipei',
  'North Asia Standard Time': 'Asia/Krasnoyarsk',
  'North Asia East Standard Time': 'Asia/Irkutsk',
  'Vladivostok Standard Time': 'Asia/Vladivostok',
  'Ulaanbaatar Standard Time': 'Asia/Ulaanbaatar',
  'W. Mongolia Standard Time': 'Asia/Hovd',
  'W. Australia Standard Time': 'Australia/Perth',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'Korea Standard Time': 'Asia/Seoul',
  'Cen. Australia Standard Time': 'Australia/Adelaide',
  'AUS Central Standard Time': 'Australia/Darwin',
  'AUS Eastern Standard Time': 'Australia/Sydney',
  'E. Australia Standard Time': 'Australia/Brisbane',
  'Tasmania Standard Time': 'Australia/Hobart',
  'New Zealand Standard Time': 'Pacific/Auckland',
  'Fiji Standard Time': 'Pacific/Fiji',
  'Samoa Standard Time': 'Pacific/Apia',
  'Tonga Standard Time': 'Pacific/Tongatapu',
  'Central Pacific Standard Time': 'Pacific/Guadalcanal',
  'West Pacific Standard Time': 'Pacific/Port_Moresby',
  'SA Eastern Standard Time': 'America/Cayenne',
  'SA Western Standard Time': 'America/La_Paz',
  'Pacific SA Standard Time': 'America/Santiago',
  'Montevideo Standard Time': 'America/Montevideo',
  'Venezuela Standard Time': 'America/Caracas',
  'Paraguay Standard Time': 'America/Asuncion',
  'Bahia Standard Time': 'America/Bahia',
  'Mid-Atlantic Standard Time': 'Etc/GMT+2',
  'Azores Standard Time': 'Atlantic/Azores',
  'Cape Verde Standard Time': 'Atlantic/Cape_Verde',
  'Belarus Standard Time': 'Europe/Minsk',
  'Kaliningrad Standard Time': 'Europe/Kaliningrad',
  'Russia Time Zone 3': 'Europe/Samara',
  'Ekaterinburg Standard Time': 'Asia/Yekaterinburg',
  'Omsk Standard Time': 'Asia/Omsk',
  'Altai Standard Time': 'Asia/Barnaul',
  'Libya Standard Time': 'Africa/Tripoli',
  'Namibia Standard Time': 'Africa/Windhoek',
  'Sudan Standard Time': 'Africa/Khartoum',
  'Jordan Standard Time': 'Asia/Amman',
  'Middle East Standard Time': 'Asia/Beirut',
  'Syria Standard Time': 'Asia/Damascus',
  'West Bank Standard Time': 'Asia/Hebron',
  'Aleutian Standard Time': 'America/Adak',
  'Yukon Standard Time': 'America/Whitehorse',
  'Haiti Standard Time': 'America/Port-au-Prince',
  'Cuba Standard Time': 'America/Havana',
  'Turks And Caicos Standard Time': 'America/Grand_Turk',
  'Magallanes Standard Time': 'America/Punta_Arenas',
  'Saint Pierre Standard Time': 'America/Miquelon',
  'Easter Island Standard Time': 'Pacific/Easter',
  'Marquesas Standard Time': 'Pacific/Marquesas',
  'Line Islands Standard Time': 'Pacific/Kiritimati',
  'Norfolk Standard Time': 'Pacific/Norfolk',
  'Chatham Islands Standard Time': 'Pacific/Chatham',
  'Lord Howe Standard Time': 'Australia/Lord_Howe',
  'Astrakhan Standard Time': 'Europe/Astrakhan',
  'Saratov Standard Time': 'Europe/Saratov',
  'Volgograd Standard Time': 'Europe/Volgograd',
  'Transbaikal Standard Time': 'Asia/Chita',
  'Yakutsk Standard Time': 'Asia/Yakutsk',
  'Sakhalin Standard Time': 'Asia/Sakhalin',
  'Magadan Standard Time': 'Asia/Magadan',
  'Russia Time Zone 10': 'Asia/Srednekolymsk',
  'Russia Time Zone 11': 'Asia/Kamchatka',
  'Bougainville Standard Time': 'Pacific/Bougainville',
  'Tocantins Standard Time': 'America/Araguaina',
  'Central Brazilian Standard Time': 'America/Cuiaba',
  'Qyzylorda Standard Time': 'Asia/Qyzylorda',
  'West Asia Standard Time': 'Asia/Tashkent',
  'North Korea Standard Time': 'Asia/Pyongyang',
  'Aus Central W. Standard Time': 'Australia/Eucla',
  'UTC-02': 'Etc/GMT+2',
  'UTC-08': 'Etc/GMT+8',
  'UTC-09': 'Etc/GMT+9',
  'UTC+12': 'Etc/GMT-12',
  'UTC+13': 'Etc/GMT-13',
  'British Columbia Standard Time': 'America/Vancouver',
  'Alberta Standard Time': 'America/Edmonton',
  'Manitoba Standard Time': 'America/Winnipeg',
  'Greenland Standard Time': 'America/Nuuk',
  'Sao Tome Standard Time': 'Africa/Sao_Tome',
  'South Sudan Standard Time': 'Africa/Juba',
  'Mauritius Standard Time': 'Indian/Mauritius',
  'N. Central Asia Standard Time': 'Asia/Novosibirsk',
  'Tomsk Standard Time': 'Asia/Tomsk',
};

/** Windows zone *display* name → Windows zone id, from the comment CLDR's
 *  windowsZones table puts above each zone. Microsoft Bookings labels times
 *  with these (getStaffAvailability's documented example uses
 *  `"(UTC-08:00) Pacific Time (US & Canada)"`), and neither the id map nor
 *  `Intl` resolves them, so without this table they fell back to the fixed
 *  standard offset in the prefix: an hour off whenever DST applies. */
const WINDOWS_DISPLAY_NAMES: Record<string, string> = {
  '(UTC-12:00) International Date Line West': 'Dateline Standard Time',
  '(UTC-11:00) Coordinated Universal Time-11': 'UTC-11',
  '(UTC-10:00) Aleutian Islands': 'Aleutian Standard Time',
  '(UTC-10:00) Hawaii': 'Hawaiian Standard Time',
  '(UTC-09:30) Marquesas Islands': 'Marquesas Standard Time',
  '(UTC-09:00) Alaska': 'Alaskan Standard Time',
  '(UTC-09:00) Coordinated Universal Time-09': 'UTC-09',
  '(UTC-08:00) Baja California': 'Pacific Standard Time (Mexico)',
  '(UTC-08:00) Coordinated Universal Time-08': 'UTC-08',
  '(UTC-08:00) Pacific Time (US & Canada)': 'Pacific Standard Time',
  '(UTC-07:00) Arizona': 'US Mountain Standard Time',
  '(UTC-07:00) Chihuahua, La Paz, Mazatlan': 'Mountain Standard Time (Mexico)',
  '(UTC-07:00) Mountain Time (US & Canada)': 'Mountain Standard Time',
  '(UTC-07:00) British Columbia': 'British Columbia Standard Time',
  '(UTC-07:00) Yukon': 'Yukon Standard Time',
  '(UTC-07:00) Alberta': 'Alberta Standard Time',
  '(UTC-06:00) Central America': 'Central America Standard Time',
  '(UTC-06:00) Central Time (US & Canada)': 'Central Standard Time',
  '(UTC-06:00) Easter Island': 'Easter Island Standard Time',
  '(UTC-06:00) Guadalajara, Mexico City, Monterrey': 'Central Standard Time (Mexico)',
  '(UTC-06:00) Saskatchewan': 'Canada Central Standard Time',
  '(UTC-05:00) Manitoba': 'Manitoba Standard Time',
  '(UTC-05:00) Bogota, Lima, Quito, Rio Branco': 'SA Pacific Standard Time',
  '(UTC-05:00) Chetumal': 'Eastern Standard Time (Mexico)',
  '(UTC-05:00) Eastern Time (US & Canada)': 'Eastern Standard Time',
  '(UTC-05:00) Haiti': 'Haiti Standard Time',
  '(UTC-05:00) Havana': 'Cuba Standard Time',
  '(UTC-05:00) Indiana (East)': 'US Eastern Standard Time',
  '(UTC-05:00) Turks and Caicos': 'Turks And Caicos Standard Time',
  '(UTC-04:00) Asuncion': 'Paraguay Standard Time',
  '(UTC-04:00) Atlantic Time (Canada)': 'Atlantic Standard Time',
  '(UTC-04:00) Caracas': 'Venezuela Standard Time',
  '(UTC-04:00) Cuiaba': 'Central Brazilian Standard Time',
  '(UTC-04:00) Georgetown, La Paz, Manaus, San Juan': 'SA Western Standard Time',
  '(UTC-04:00) Santiago': 'Pacific SA Standard Time',
  '(UTC-03:30) Newfoundland': 'Newfoundland Standard Time',
  '(UTC-03:00) Araguaina': 'Tocantins Standard Time',
  '(UTC-03:00) Brasilia': 'E. South America Standard Time',
  '(UTC-03:00) Cayenne, Fortaleza': 'SA Eastern Standard Time',
  '(UTC-03:00) City of Buenos Aires': 'Argentina Standard Time',
  '(UTC-03:00) Greenland': 'Greenland Standard Time',
  '(UTC-03:00) Montevideo': 'Montevideo Standard Time',
  '(UTC-03:00) Punta Arenas': 'Magallanes Standard Time',
  '(UTC-03:00) Saint Pierre and Miquelon': 'Saint Pierre Standard Time',
  '(UTC-03:00) Salvador': 'Bahia Standard Time',
  '(UTC-02:00) Coordinated Universal Time-02': 'UTC-02',
  '(UTC-01:00) Azores': 'Azores Standard Time',
  '(UTC-01:00) Cabo Verde Is.': 'Cape Verde Standard Time',
  '(UTC) Coordinated Universal Time': 'UTC',
  '(UTC+00:00) Dublin, Edinburgh, Lisbon, London': 'GMT Standard Time',
  '(UTC+00:00) Monrovia, Reykjavik': 'Greenwich Standard Time',
  '(UTC+00:00) Sao Tome': 'Sao Tome Standard Time',
  '(UTC+01:00) Casablanca': 'Morocco Standard Time',
  '(UTC+01:00) Amsterdam, Berlin, Bern, Rome, Stockholm, Vienna': 'W. Europe Standard Time',
  '(UTC+01:00) Belgrade, Bratislava, Budapest, Ljubljana, Prague': 'Central Europe Standard Time',
  '(UTC+01:00) Brussels, Copenhagen, Madrid, Paris': 'Romance Standard Time',
  '(UTC+01:00) Sarajevo, Skopje, Warsaw, Zagreb': 'Central European Standard Time',
  '(UTC+01:00) West Central Africa': 'W. Central Africa Standard Time',
  '(UTC+02:00) Amman': 'Jordan Standard Time',
  '(UTC+02:00) Athens, Bucharest': 'GTB Standard Time',
  '(UTC+02:00) Beirut': 'Middle East Standard Time',
  '(UTC+02:00) Cairo': 'Egypt Standard Time',
  '(UTC+02:00) Chisinau': 'E. Europe Standard Time',
  '(UTC+02:00) Damascus': 'Syria Standard Time',
  '(UTC+02:00) Gaza, Hebron': 'West Bank Standard Time',
  '(UTC+02:00) Harare, Pretoria': 'South Africa Standard Time',
  '(UTC+02:00) Helsinki, Kyiv, Riga, Sofia, Tallinn, Vilnius': 'FLE Standard Time',
  '(UTC+02:00) Jerusalem': 'Israel Standard Time',
  '(UTC+02:00) Juba': 'South Sudan Standard Time',
  '(UTC+02:00) Kaliningrad': 'Kaliningrad Standard Time',
  '(UTC+02:00) Khartoum': 'Sudan Standard Time',
  '(UTC+02:00) Tripoli': 'Libya Standard Time',
  '(UTC+02:00) Windhoek': 'Namibia Standard Time',
  '(UTC+03:00) Baghdad': 'Arabic Standard Time',
  '(UTC+03:00) Istanbul': 'Turkey Standard Time',
  '(UTC+03:00) Kuwait, Riyadh': 'Arab Standard Time',
  '(UTC+03:00) Minsk': 'Belarus Standard Time',
  '(UTC+03:00) Moscow, St. Petersburg': 'Russian Standard Time',
  '(UTC+03:00) Nairobi': 'E. Africa Standard Time',
  '(UTC+03:30) Tehran': 'Iran Standard Time',
  '(UTC+04:00) Abu Dhabi, Muscat': 'Arabian Standard Time',
  '(UTC+04:00) Astrakhan, Ulyanovsk': 'Astrakhan Standard Time',
  '(UTC+04:00) Baku': 'Azerbaijan Standard Time',
  '(UTC+04:00) Izhevsk, Samara': 'Russia Time Zone 3',
  '(UTC+04:00) Port Louis': 'Mauritius Standard Time',
  '(UTC+04:00) Saratov': 'Saratov Standard Time',
  '(UTC+04:00) Tbilisi': 'Georgian Standard Time',
  '(UTC+04:00) Volgograd': 'Volgograd Standard Time',
  '(UTC+04:00) Yerevan': 'Caucasus Standard Time',
  '(UTC+04:30) Kabul': 'Afghanistan Standard Time',
  '(UTC+05:00) Ashgabat, Tashkent': 'West Asia Standard Time',
  '(UTC+05:00) Ekaterinburg': 'Ekaterinburg Standard Time',
  '(UTC+05:00) Islamabad, Karachi': 'Pakistan Standard Time',
  '(UTC+05:00) Qyzylorda': 'Qyzylorda Standard Time',
  '(UTC+05:30) Chennai, Kolkata, Mumbai, New Delhi': 'India Standard Time',
  '(UTC+05:30) Sri Jayawardenepura': 'Sri Lanka Standard Time',
  '(UTC+05:45) Kathmandu': 'Nepal Standard Time',
  '(UTC+06:00) Astana': 'Central Asia Standard Time',
  '(UTC+06:00) Dhaka': 'Bangladesh Standard Time',
  '(UTC+06:00) Omsk': 'Omsk Standard Time',
  '(UTC+06:30) Yangon (Rangoon)': 'Myanmar Standard Time',
  '(UTC+07:00) Bangkok, Hanoi, Jakarta': 'SE Asia Standard Time',
  '(UTC+07:00) Barnaul, Gorno-Altaysk': 'Altai Standard Time',
  '(UTC+07:00) Hovd': 'W. Mongolia Standard Time',
  '(UTC+07:00) Krasnoyarsk': 'North Asia Standard Time',
  '(UTC+07:00) Novosibirsk': 'N. Central Asia Standard Time',
  '(UTC+07:00) Tomsk': 'Tomsk Standard Time',
  '(UTC+08:00) Beijing, Chongqing, Hong Kong, Urumqi': 'China Standard Time',
  '(UTC+08:00) Irkutsk': 'North Asia East Standard Time',
  '(UTC+08:00) Kuala Lumpur, Singapore': 'Singapore Standard Time',
  '(UTC+08:00) Perth': 'W. Australia Standard Time',
  '(UTC+08:00) Taipei': 'Taipei Standard Time',
  '(UTC+08:00) Ulaanbaatar': 'Ulaanbaatar Standard Time',
  '(UTC+08:45) Eucla': 'Aus Central W. Standard Time',
  '(UTC+09:00) Chita': 'Transbaikal Standard Time',
  '(UTC+09:00) Osaka, Sapporo, Tokyo': 'Tokyo Standard Time',
  '(UTC+09:00) Pyongyang': 'North Korea Standard Time',
  '(UTC+09:00) Seoul': 'Korea Standard Time',
  '(UTC+09:00) Yakutsk': 'Yakutsk Standard Time',
  '(UTC+09:30) Adelaide': 'Cen. Australia Standard Time',
  '(UTC+09:30) Darwin': 'AUS Central Standard Time',
  '(UTC+10:00) Brisbane': 'E. Australia Standard Time',
  '(UTC+10:00) Canberra, Melbourne, Sydney': 'AUS Eastern Standard Time',
  '(UTC+10:00) Guam, Port Moresby': 'West Pacific Standard Time',
  '(UTC+10:00) Hobart': 'Tasmania Standard Time',
  '(UTC+10:00) Vladivostok': 'Vladivostok Standard Time',
  '(UTC+10:30) Lord Howe Island': 'Lord Howe Standard Time',
  '(UTC+11:00) Bougainville Island': 'Bougainville Standard Time',
  '(UTC+11:00) Chokurdakh': 'Russia Time Zone 10',
  '(UTC+11:00) Magadan': 'Magadan Standard Time',
  '(UTC+11:00) Norfolk Island': 'Norfolk Standard Time',
  '(UTC+11:00) Sakhalin': 'Sakhalin Standard Time',
  '(UTC+11:00) Solomon Is., New Caledonia': 'Central Pacific Standard Time',
  '(UTC+12:00) Anadyr, Petropavlovsk-Kamchatsky': 'Russia Time Zone 11',
  '(UTC+12:00) Auckland, Wellington': 'New Zealand Standard Time',
  '(UTC+12:00) Coordinated Universal Time+12': 'UTC+12',
  '(UTC+12:00) Fiji': 'Fiji Standard Time',
  '(UTC+12:45) Chatham Islands': 'Chatham Islands Standard Time',
  '(UTC+13:00) Coordinated Universal Time+13': 'UTC+13',
  "(UTC+13:00) Nuku'alofa": 'Tonga Standard Time',
  '(UTC+13:00) Samoa': 'Samoa Standard Time',
  '(UTC+14:00) Kiritimati Island': 'Line Islands Standard Time',
};

/** A display name as matched: whitespace collapsed, case folded, and the
 *  `(GMT±HH:MM)` prefix older Windows versions used read as `(UTC±HH:MM)`. */
function displayKey(name: string): string {
  return name
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/^\(gmt/, '(utc');
}

const DISPLAY_TO_WINDOWS = new Map(
  Object.entries(WINDOWS_DISPLAY_NAMES).map(([name, id]) => [displayKey(name), id]),
);

/** The IANA zone for a Windows zone id or display name, if it is one. */
function windowsToIana(tz: string): string | undefined {
  return WINDOWS_TO_IANA[tz] ?? WINDOWS_TO_IANA[DISPLAY_TO_WINDOWS.get(displayKey(tz)) ?? ''];
}

/** Windows *display* names, `"(UTC-08:00) Pacific Time (US & Canada)"`, carry
 *  their standard offset in the prefix. This is the last resort for a display
 *  name the table above does not list: the prefix is the zone's standard
 *  offset, so during DST it can be an hour off, still far better than the
 *  treat-as-UTC fallback (hours off). */
function displayNameOffsetMinutes(tz: string): number | null {
  const m = /^\((?:UTC|GMT)(?:([+-])(\d{2}):(\d{2}))?\)/.exec(tz);
  if (!m) return null;
  if (!m[1]) return 0; // "(UTC) Coordinated Universal Time"
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3]));
}

/** Offset of `tz` (IANA name, Windows id or Windows display name) at `date`, in
 *  minutes east of UTC, or `null` if the zone can't be resolved. */
export function zoneOffsetMinutes(tz: string, date: Date): number | null {
  const zone = windowsToIana(tz) ?? tz;
  let dtf: Intl.DateTimeFormat;
  try {
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return displayNameOffsetMinutes(tz);
  }
  const map: Record<string, string> = {};
  for (const p of dtf.formatToParts(date)) map[p.type] = p.value;
  const asUTC = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour),
    Number(map.minute),
    Number(map.second),
  );
  // The formatter drops sub-second precision (rounding down), so compare against
  // the same whole second: a Date carrying milliseconds otherwise yields a
  // fractional offset (329.99 for +05:30).
  return (asUTC - Math.floor(date.getTime() / 1000) * 1000) / 60_000;
}

const DAY_MS = 86_400_000;

/** A local wall-clock `2026-07-20T15:00:00` (no offset) in zone `tz` → canonical
 *  UTC instant, or `undefined` if the local string is malformed. Falls back to
 *  treating the value as UTC when the zone can't be resolved.
 *
 *  Around a DST transition it follows RFC 5545 §3.3.5, like `zonedToInstant` in
 *  `time.ts`: a time that happens twice (an overlap) is its first occurrence,
 *  and a time that never happens (a gap) is read with the offset in force
 *  before the gap. */
export function localToInstant(
  isoLocal: string,
  tz: string,
  formatUTC: (epochMs: number) => string,
): string | undefined {
  const guess = Date.parse(isoLocal + 'Z');
  if (Number.isNaN(guess)) return undefined;
  // DST transitions are far more than 48h apart, so the offsets a day either
  // side bracket the only two readings this wall-clock time can have.
  const before = zoneOffsetMinutes(tz, new Date(guess - DAY_MS));
  if (before === null) return isoLocal + 'Z';
  const after = zoneOffsetMinutes(tz, new Date(guess + DAY_MS)) ?? before;
  // No transition nearby: one reading, nothing to choose between.
  if (after === before) return formatUTC(guess - before * 60_000);
  // A reading is real when the zone is actually on that offset at the instant
  // it names. Both real is an overlap, and the larger offset is the earlier
  // instant; neither is a gap.
  const real = [before, after].filter(
    (offset) => zoneOffsetMinutes(tz, new Date(guess - offset * 60_000)) === offset,
  );
  const offset = real.length > 0 ? Math.max(...real) : before;
  return formatUTC(guess - offset * 60_000);
}
