import type { Routine } from "@argo/contracts";
import { DAILY_JOB_STARTERS } from "@argo/contracts";
import { offersDailyJob } from "@argo/core";
import { useEffect, useState } from "react";
import { View } from "react-native";
import type { MobileSnapshot } from "../../lib/api";
import { rpc } from "../../lib/api";
import { NativeActionButton } from "../native-action-button";

/** One-tap follow-ups to a new member's first answer, while nothing repeats yet. */
export function DailyJobOffer({
  botId,
  snapshot,
  running,
  botCount,
  onPick,
}: {
  botId: string;
  snapshot: MobileSnapshot | null;
  running: boolean;
  botCount: number;
  onPick: (text: string) => void;
}) {
  const [routines, setRoutines] = useState<Routine[]>();
  const candidate = offersDailyJob({ snapshot, running, botCount, routines: [] });
  useEffect(() => {
    if (!candidate) return;
    let current = true;
    rpc("routines/list", { botId })
      .then((rows) => {
        if (current) setRoutines(rows);
      })
      // Without the list, a job may already exist, so nothing is offered.
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [botId, candidate]);
  if (!offersDailyJob({ snapshot, running, botCount, routines })) return null;
  return (
    <View style={{ gap: 8, marginTop: 8 }}>
      {DAILY_JOB_STARTERS.map((text) => (
        <NativeActionButton
          key={text}
          label={text}
          onPress={() => onPick(text)}
          prominence="secondary"
          size="compact"
          fill={false}
        />
      ))}
    </View>
  );
}
