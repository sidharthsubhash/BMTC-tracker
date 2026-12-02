# NammaPulse

NammaPulse shows Bengaluru bus positions, route directions and arrivals at nearby stops. The browser applies incoming vehicle updates once per second and animates between reported GPS positions. A bus stays at its last position while the app waits for another fix.

## Run locally

Use Node.js 24. From the project folder, run `npm ci` and `npm run dev`, then open [the tracker](http://localhost:5173). Vite forwards API calls to the Node server on port 3001. If Node reports a certificate verification error on a network that uses an organization-installed certificate, enable the OS trust store with `$env:NODE_USE_SYSTEM_CA='1'` in PowerShell before starting the app.

## Host the whole app on Render

1. Put the project in a GitHub repository. Include the lockfile. The existing ignore file excludes dependencies, build output and the local transit cache.
2. In Render, create a **Web Service** from the repository. Choose Node, use `npm ci --include=dev && npm run build` for the build command and `npm start` for the start command.
3. Choose an always-on instance for continuous fleet collection. Leave `VITE_API_BASE` unset. Express serves the built frontend and API on the port Render assigns.
4. Open `/api/health` on the service URL. Check `connectedSockets` and `initialSweepDone` after startup, then open the service homepage.

The server needs outbound HTTPS and WebSocket access to the transit provider. On a fresh installation it downloads the route and stop catalogs before serving requests. See the [Render Express guide](https://render.com/docs/deploy-node-express-app).

## Use Vercel for the frontend

1. Deploy the Node service above and confirm its health endpoint responds.
2. Import the same GitHub repository into Vercel. Select **Vite**, set the build command to `npm run build` and the output directory to `dist`.
3. Set `VITE_API_BASE` to the public HTTPS origin of the Node service, for example `https://your-service.onrender.com`. The frontend appends `/api` itself. Apply the variable to Production and any Preview deployments that should use this backend.
4. Deploy, or redeploy after changing the variable. Open the Vercel URL, search for a route and check the feed indicator.

The collector keeps upstream sockets, a fleet cache and polling loops alive between requests. Vercel Functions have a maximum invocation duration, so keep the collector running on the Node host. See [Vite on Vercel](https://vercel.com/docs/frameworks/frontend/vite) and [function duration](https://vercel.com/docs/functions/configuring-functions/duration).
