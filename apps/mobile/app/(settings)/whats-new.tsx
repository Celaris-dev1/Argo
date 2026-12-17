import { ScrollView, StyleSheet, Text, View } from "react-native";
import { mobileTokens } from "../../lib/appearance";
import { useI18n } from "../../lib/i18n";
import { native, useThemedStyles } from "../../lib/native";
import { useSideInsets } from "../../lib/side-insets";

/**
 * What's new — mirrors the public changelog at argoai.top/changelog so the
 * app never shows stale pricing or model claims. Update on each ship.
 * Benchmarked against Comma/Hark/Muse/Grok Bot/Nubo/yuBot patterns: one clear
 * headline number per card, plan tags up front, short bullets, no walls of text.
 */
const ENTRIES: { date: string; title: string; tag: string; bullets: string[] }[] = [
  {
    date: "December 17, 2026",
    title: "Paid plans halved",
    tag: "$7.50 / $17.50",
    bullets: [
      "Navigator is now $7.50/month and Desktop $17.50/month, permanently.",
      "Navigator gets 50M uncensored tokens a day, up from 25M.",
      "Cerberus tool calling fixed — it writes files, edits and runs commands for real now, no fake done.",
      "More machines, bots spread evenly — steadier and faster under load.",
    ],
  },
  {
    date: "December 16, 2026",
    title: "Argonaut free, no login",
    tag: "FREE · NO LOGIN",
    bullets: [
      "Qwen 10M, GPT-6.3 Astra 5M, Symbiosis v2 / Palamedes / Cerberus 10M tokens a day.",
      "Free login doubles every limit, plus 20M shared free-model tokens a day.",
      "Install: curl -fsSL https://argonautcli.com/install.sh | sh",
    ],
  },
  {
    date: "Every day",
    title: "Scout stays free",
    tag: "FREE",
    bullets: [
      "Qwen 20M, GPT-6.3 Astra 10M, Symbiosis v2 / Palamedes / Cerberus 20M a day.",
      "Plus 20M shared free-model tokens a day, GPT-6.1 Sol included.",
      "Uncensored models included on every plan. No card needed.",
    ],
  },
];

export default function WhatsNew() {
  const sideInsets = useSideInsets();
  const { t } = useI18n();
  const styles = useThemedStyles(createStyles);
  return (
    <ScrollView
      style={[styles.screen, sideInsets]}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
    >
      <Text style={styles.headline}>{t("What's new")}</Text>
      <Text style={styles.sub}>{t("Everything Argo and Argonaut shipped, newest first.")}</Text>
      {ENTRIES.map((entry) => (
        <View key={entry.title} style={styles.card}>
          <View style={styles.cardHead}>
            <Text style={styles.date}>{entry.date}</Text>
            <View style={styles.tag}>
              <Text style={styles.tagText}>{entry.tag}</Text>
            </View>
          </View>
          <Text style={styles.title}>{t(entry.title)}</Text>
          {entry.bullets.map((bullet) => (
            <Text key={bullet} style={styles.bullet}>
              {"•  "}
              {bullet}
            </Text>
          ))}
        </View>
      ))}
      <Text style={styles.footer}>{t("Full history at argoai.top/changelog")}</Text>
    </ScrollView>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { paddingHorizontal: 16, paddingTop: 20, paddingBottom: 40, gap: 14 },
    headline: { color: tokens.foreground, fontSize: 30, fontWeight: "800", letterSpacing: -0.5 },
    sub: { color: tokens.mutedForeground, fontSize: 15, marginTop: -8, marginBottom: 4 },
    card: {
      backgroundColor: tokens.card,
      borderColor: tokens.border,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: 20,
      padding: 18,
      gap: 8,
    },
    cardHead: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
    date: { color: tokens.mutedForeground, fontSize: 13, fontWeight: "600" },
    tag: {
      backgroundColor: "#ff6b1a22",
      borderRadius: 99,
      paddingHorizontal: 10,
      paddingVertical: 3,
    },
    tagText: { color: "#ff6b1a", fontSize: 12, fontWeight: "700" },
    title: { color: tokens.foreground, fontSize: 20, fontWeight: "700", letterSpacing: -0.3 },
    bullet: { color: tokens.mutedForeground, fontSize: 15, lineHeight: 21 },
    footer: { color: tokens.mutedForeground, fontSize: 13, textAlign: "center", marginTop: 6 },
  });
}
