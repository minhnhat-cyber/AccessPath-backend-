This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Additional map sources

**Traffy Fondue Exchange** is a read-only map layer. Set `TRAFFY_USERNAME` and `TRAFFY_PASSWORD` in the backend `.env` using the Exchange account issued by Traffy. Set `TRAFFY_ORG_ID` only when selecting an organization allowed by your account. The layer aggregates recent reports into roughly 200 m areas near the selected campus. It returns counts and categories without descriptions, photos, addresses or exact report positions.

**Valhalla** is an optional comparison in Directions. The local demo uses the FOSSGIS public Valhalla server with a per-process request limit. To use your own service instead, set `VALHALLA_ROUTE_URL` to its full `/route` URL.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repositorgity](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.


## OpenStreetMap accessibility layer

Use the **OSM accessibility** map control to load mapped steps, wheelchair access, wheelchair ramps, kerbs, incline and tactile paving near the current campus. Click a purple O marker/line or use the feature selector to inspect tags and open the original OSM feature. Missing information stays Unknown. The layer is separate from AccessPath obstacle reports and does not affect challenge/trust or route ranking.

The backend endpoint `/api/osm?campus=huamak|suvarnabhumi` needs the existing backend authorization token, but no additional provider key. It queries a fixed campus area on demand, caps display at 300 features, caches per campus for 30 minutes and backs off for 60 seconds after errors. An unavailable feed and an empty result are distinct states. Public Overpass availability and campus data coverage are not guaranteed. Display attribution links to OpenStreetMap contributors and the ODbL license.
