"use client";

import { ClientOnly } from "@/components/client-only";
import { OnboardingScreen } from "@/components/onboarding-screen";

export default function ResetPasswordPage() {
  return (
    <ClientOnly>
      <OnboardingScreen kind="reset" />
    </ClientOnly>
  );
}
