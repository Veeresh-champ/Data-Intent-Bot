"use client";

import { ClientOnly } from "@/components/client-only";
import { OnboardingScreen } from "@/components/onboarding-screen";

export default function InvitePage() {
  return (
    <ClientOnly>
      <OnboardingScreen kind="invite" />
    </ClientOnly>
  );
}
