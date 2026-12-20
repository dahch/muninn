import http from "node:http";
import { createApp } from "./app.js";

const port = Number(process.env.PORT ?? 3000);
const app = createApp();
const server = http.createServer(app.handler);

server.listen(port, () => {
  console.log(`expense service listening on http://127.0.0.1:${port}`);
});
