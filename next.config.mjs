import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Deze map is het project. Zonder dit koos Next.js de thuismap (daar staat ook een
  // package-lock.json) en deed de dev-server zoveel bestandswerk dat uitgaande verbindingen (NOS,
  // Groq, Tavily) bleven hangen: gezien op 17 november 2026.
  outputFileTracingRoot: path.dirname(fileURLToPath(import.meta.url)),
  // Een tweede server naast de gewone, bijvoorbeeld voor de evaluatie (evaluation/README.md):
  // NEXT_DIST_DIR=.next-eval, zodat ze elkaars bouwmap niet raken.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  // Het oude adres van de designpreview: de app staat nu gewoon op /.
  async redirects() {
    return [{ source: '/design-preview', destination: '/', permanent: false }];
  },
};

export default nextConfig;
