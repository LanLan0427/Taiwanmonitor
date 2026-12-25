const WIND_POINTS = ['北', '東北', '東', '東南', '南', '西南', '西', '西北'];

/** CWA wind direction in degrees (where the wind comes from) as text; '' when missing. */
export function formatWindDirection(degrees: unknown, speed: number): string {
    if (speed === 0) return '靜風';
    const value = parseFloat(String(degrees ?? ''));
    if (value === 990) return '風向不定'; // CWA code for variable wind
    if (!(value >= 0 && value <= 360)) return ''; // -99 means no reading
    return `${WIND_POINTS[Math.round(value / 45) % 8]}風`;
}
