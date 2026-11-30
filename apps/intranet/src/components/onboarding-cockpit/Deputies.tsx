"use client";

import { useState } from "react";

import { api } from "@advantis/convex/api";
import { type Id } from "@advantis/convex/dataModel";
import { useMutation, useQuery } from "convex/react";
import { type FunctionReturnType } from "convex/server";
import { Palmtree, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useErrorHandler } from "@/hooks/use-error-handler";

import { todayIso } from "./shared";

type Person = FunctionReturnType<typeof api.performance.onboarding.assignees>[number];

const de = (iso: string) => iso.split("-").reverse().join(".");

/**
 * Holiday cover (Vahan, 30.11.2026): while someone is away a colleague
 * works her cases next to her own (marked "für …"); the cases stay hers
 * and she gets no new ones. Admins and team leads set it up.
 */
export function Deputies({ people }: { people: Person[] | undefined }) {
  const t = useTranslations("OnboardingCockpit");
  const handleError = useErrorHandler();
  const rows = useQuery(api.performance.onboarding.deputies, {});
  const setDeputy = useMutation(api.performance.onboarding.setDeputy);
  const endDeputy = useMutation(api.performance.onboarding.endDeputy);
  const team = (people ?? []).filter((p) => p.member || p.lead);
  const [owner, setOwner] = useState("");
  const [deputy, setDeputyId] = useState("");
  const [from, setFrom] = useState(todayIso());
  const [until, setUntil] = useState("");
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    try {
      await setDeputy({
        ownerUserId: owner as Id<"users">,
        deputyUserId: deputy as Id<"users">,
        from,
        until,
      });
      toast.success(t("deputy.saved"));
      setOwner("");
      setDeputyId("");
      setUntil("");
    } catch (e) {
      handleError(e, t("case.saveError"));
    } finally {
      setBusy(false);
    }
  };

  const end = async (id: Id<"onboardingDeputies">) => {
    try {
      await endDeputy({ deputyId: id });
      toast.success(t("deputy.ended"));
    } catch (e) {
      handleError(e, t("case.saveError"));
    }
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Palmtree className="h-4 w-4 text-muted-foreground" />
          {t("deputy.title")}
        </CardTitle>
        <p className="text-sm text-muted-foreground">{t("deputy.hint")}</p>
      </CardHeader>
      <CardContent className="space-y-4">
        {rows && rows.length > 0 && (
          <ul className="space-y-2">
            {rows.map((r) => (
              <li
                key={r._id}
                className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 px-3 py-2 text-sm"
              >
                <span>
                  {t("deputy.line", {
                    owner: r.ownerName,
                    deputy: r.deputyName,
                    from: de(r.from),
                    until: de(r.until),
                  })}
                </span>
                <Badge variant={r.active ? "warning" : "muted"}>
                  {r.active ? t("deputy.active") : t("deputy.upcoming")}
                </Badge>
                <Button
                  variant="ghost"
                  size="sm"
                  className="ml-auto"
                  onClick={() => void end(r._id)}
                >
                  <X className="mr-1 h-3.5 w-3.5" />
                  {r.active ? t("deputy.end") : t("deputy.remove")}
                </Button>
              </li>
            ))}
          </ul>
        )}
        <div className="grid gap-3 sm:grid-cols-4">
          <div className="space-y-1.5">
            <Label>{t("deputy.owner")}</Label>
            <Select value={owner} onValueChange={setOwner}>
              <SelectTrigger>
                <SelectValue placeholder={t("dist.choose")} />
              </SelectTrigger>
              <SelectContent>
                {team.map((p) => (
                  <SelectItem key={p.userId} value={p.userId}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>{t("deputy.deputy")}</Label>
            <Select value={deputy} onValueChange={setDeputyId}>
              <SelectTrigger>
                <SelectValue placeholder={t("dist.choose")} />
              </SelectTrigger>
              <SelectContent>
                {team
                  .filter((p) => p.userId !== owner)
                  .map((p) => (
                    <SelectItem key={p.userId} value={p.userId}>
                      {p.name}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ob-dep-from">{t("deputy.from")}</Label>
            <Input
              id="ob-dep-from"
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ob-dep-until">{t("deputy.until")}</Label>
            <Input
              id="ob-dep-until"
              type="date"
              min={from}
              value={until}
              onChange={(e) => setUntil(e.target.value)}
            />
          </div>
        </div>
        <Button onClick={() => void save()} disabled={busy || !owner || !deputy || !from || !until}>
          {t("deputy.save")}
        </Button>
      </CardContent>
    </Card>
  );
}
