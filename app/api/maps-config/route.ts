export async function GET() {
  const apiKey = process.env.GOOGLE_MAPS_DEMO_API?.trim()
  if (!apiKey) {
    return Response.json({ error: 'Google Maps is not configured.' }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
    })
  }

  return Response.json({ apiKey }, { headers: { 'Cache-Control': 'no-store' } })
}
