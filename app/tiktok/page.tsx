import { notFound } from 'next/navigation';
import { DEFAULT_KEY, greenscreenConfig } from '@/lib/greenscreen';
import { TiktokMaker } from './TiktokMaker';

// Tijdelijke pagina voor één of twee TikTok-video's met Nova (README, "TikTok-video"). Alleen in de
// ontwikkelserver (npm run dev); het interactieve prototype op / gebruikt hier niets van.
export default function TiktokPage() {
  if (process.env.NODE_ENV !== 'development') notFound();
  const config = greenscreenConfig(process.env, 'simulated');
  const variant = config?.variants.find((v) => v.id === process.env.NOVA_TIKTOK_VARIANT) ?? config?.variants.find((v) => v.id === config.variant);
  return (
    <TiktokMaker
      keySettings={config?.key ?? DEFAULT_KEY}
      // Stilstaand beeld van Nova voor de voorvertoning zolang er nog geen opname is.
      poster={variant?.posterStaand ?? variant?.poster ?? null}
      // Voor de eindkaart: NOVA_WEBSITE in .env.local, bijvoorbeeld nova-nieuws.nl.
      website={process.env.NOVA_WEBSITE || null}
    />
  );
}
