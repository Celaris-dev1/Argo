/** @jsxRuntime automatic */
import type { TransactionalEmail } from "@argo/adapter-kit";
import { ANDROID_APK_URL } from "@argo/contracts";
import { displayName } from "@argo/core";
import { Link, Text } from "react-email";
import { linkStyle, message } from "./email.js";

export function welcomeEmail(
  user: { email: string; name: string },
  unsubscribeUrl: string,
): Promise<TransactionalEmail> {
  return message(
    user.email,
    "Welcome to Argo",
    <>
      <Text>Hi {displayName(user.name, "there")},</Text>
      <Text>Thanks for signing up for Argo.</Text>
      <Text>
        Argo also has an{" "}
        <Link href={ANDROID_APK_URL} style={linkStyle}>
          Android app
        </Link>
        .
      </Text>
      <Text>
        Questions or ideas?{" "}
        <Link href="https://discord.gg/m9uP9SVwD7" style={linkStyle}>
          Join us on Discord
        </Link>
        .
      </Text>
      <Text>
        Argo is open source. If you like it,{" "}
        <Link href="https://github.com/celaris-dev1/argo" style={linkStyle}>
          a star on GitHub
        </Link>{" "}
        helps others find it.
      </Text>
      <Text>
        Want to run it on your own servers?{" "}
        <Link
          href="https://github.com/celaris-dev1/argo/blob/main/docs/self-host.md"
          style={linkStyle}
        >
          Self-host Argo
        </Link>
        .
      </Text>
      <Text>Have any questions? Reply to this email.</Text>
      <Text>Elie</Text>
    </>,
    unsubscribeUrl,
  );
}
