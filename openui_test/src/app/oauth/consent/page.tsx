"use client";

import { ClientOnly } from "@/components/client-only";
import { OAuthConsentScreen } from "@/components/oauth-consent";

export default function OAuthConsentPage() {
  return (
    <ClientOnly>
      <OAuthConsentScreen />
    </ClientOnly>
  );
}
