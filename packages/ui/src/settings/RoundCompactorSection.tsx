import { useState } from "react";
import { ChevronDown, Plus, Trash2 } from "lucide-react";
import { roundCompactorSettingsSchema, type RoundCompactorSettings } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { Command, CommandInput, CommandItem, CommandList } from "@/components/ui/command.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { getProviderFormLabel } from "@/lib/providerSettingsFormTypes.js";
import type { ProviderSettingsRead } from "@/hooks/useProviderSettingsView.js";
import { useRoundCompactor } from "@/hooks/useSettingService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

type Rule = RoundCompactorSettings["rules"][number];
const modes = ["hybrid", "merge", "summary"] as const;

function useLabels() {
  const { intl } = useZCodeIntl();
  return (key: string, index?: number) =>
    intl.formatMessage(
      { id: key.startsWith("common.") ? key : `settings.roundCompactor.${key}` },
      index === undefined ? undefined : { index },
    );
}

export function RoundCompactorSection() {
  const { config, retry, save, catalog } = useRoundCompactor();
  const t = useLabels();
  if (config === undefined) return <p role="status">{t("common.loading")}</p>;
  if (config === null)
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-ui-base text-destructive">
        {t("loadFailed")}
        <Button variant="outline" onClick={retry}>
          {t("common.retry")}
        </Button>
      </div>
    );
  return <PolicyEditor initial={config} save={save} catalog={catalog} />;
}

function PolicyEditor({
  initial,
  save,
  catalog,
}: {
  initial: RoundCompactorSettings;
  catalog: ProviderSettingsRead;
  save: (value: RoundCompactorSettings) => Promise<void>;
}) {
  const t = useLabels();
  const [draft, setDraft] = useState(initial);
  const [status, setStatus] = useState<
    "initial" | "dirty" | "saving" | "saved" | "invalid" | "saveFailed"
  >("initial");
  const saving = status === "saving";
  const change = (patch: Partial<RoundCompactorSettings>) => {
    setDraft({ ...draft, ...patch });
    setStatus("dirty");
  };
  const submit = async () => {
    if (saving) return;
    const result = roundCompactorSettingsSchema.safeParse(draft);
    if (!result.success) {
      setStatus("invalid");
      return;
    }
    setStatus("saving");
    try {
      await save(result.data);
      setDraft(result.data);
      setStatus("saved");
    } catch {
      setStatus("saveFailed");
    }
  };
  const invalidRule =
    status === "invalid"
      ? draft.rules.findIndex(
          (rule) =>
            !roundCompactorSettingsSchema.safeParse({
              ...initial,
              retain: draft.retain,
              rules: [rule],
            }).success,
        )
      : -1;
  const toggle = (key: "enabled" | "protectTask" | "segmentHistory" | "dynamicRetain") => (
    <SettingsRow
      searchId={`settings.roundCompactor.${key}`}
      controlLayout="compact"
      label={t(key)}
      description={t(`${key}Hint`)}
      control={
        <Switch
          aria-label={t(key)}
          checked={draft[key]}
          onCheckedChange={(value) => change({ [key]: value })}
        />
      }
    />
  );
  const number = (key: "compressionPercent" | "summaryPercent" | "retain" | "protectUsers" | "historySegments") => (
    <SettingsRow
      searchId={`settings.roundCompactor.${key}`}
      controlLayout="compact"
      label={t(key)}
      description={t(`${key}Hint`)}
      control={
        <Input
          type="number"
          name={key}
          className="w-24 tabular-nums compact-web:text-mobile-input-safe"
          aria-label={t(key)}
          min={key === "protectUsers" ? 0 : 1}
          max={key === "retain" ? 100000 : 100}
          value={Number.isNaN(draft[key]) ? "" : draft[key]}
          onChange={(event) => change({ [key]: event.currentTarget.valueAsNumber })}
        />
      }
    />
  );
  return (
    <form
      className="@container space-y-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <fieldset disabled={saving} className="min-w-0 space-y-4">
        <SettingsGroupCard>{toggle("enabled")}</SettingsGroupCard>
        <div className="grid items-start gap-4 @2xl:grid-cols-2">
          <SettingsGroupCard>
            <SettingsRow
              searchId="settings.roundCompactor.strategy"
              controlLayout="compact"
              label={t("strategy")}
              detail={
                <p className="text-ui-base text-foreground-subtle">{t(`${draft.strategy}Hint`)}</p>
              }
              control={
                <Select
                  value={draft.strategy}
                  disabled={saving}
                  onValueChange={(value) =>
                    change({ strategy: value as RoundCompactorSettings["strategy"] })
                  }
                >
                  <SelectTrigger aria-label={t("strategy")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {modes.map((mode) => (
                      <SelectItem key={mode} value={mode}>
                        {t(mode)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              }
            />
            {number("compressionPercent")}
            {toggle("dynamicRetain")}
            {number("summaryPercent")}
            {number("retain")}
          </SettingsGroupCard>
          <SettingsGroupCard>
            {toggle("protectTask")}
            {number("protectUsers")}
            {toggle("segmentHistory")}
            {number("historySegments")}
          </SettingsGroupCard>
        </div>
        <p className="text-ui-base text-foreground-subtle">{t("pin")}</p>
        <SettingsGroupCard>
          <SettingsRow
            searchId="settings.roundCompactor.rules"
            controlLayout="compact"
            label={t("rules")}
            description={t("rulesHint")}
            control={
              <Button
                variant="outline"
                type="button"
                data-testid="round-compactor-add"
                onClick={() =>
                  change({
                    rules: [
                      ...draft.rules,
                      { enabled: true, provider: "", model: "", limit: 100, trigger: 90 },
                    ],
                  })
                }
              >
                <Plus />
                {t("add")}
              </Button>
            }
          />
          {catalog.state.status === "loading" && (
            <p role="status" className="px-4 pb-3 text-ui-base">
              {t("common.loading")}
            </p>
          )}
          {catalog.state.status === "error" && (
            <div
              role="alert"
              className="flex items-center gap-2 px-4 pb-3 text-ui-base text-destructive"
            >
              {t("catalogError")}
              <Button type="button" variant="outline" onClick={catalog.reload}>
                {t("common.retry")}
              </Button>
            </div>
          )}
          {!draft.rules.length && (
            <p className="px-4 pb-3 text-ui-base text-foreground-subtle">{t("empty")}</p>
          )}
          {draft.rules.map((rule, index) => (
            <RuleEditor
              key={index}
              index={index}
              rule={rule}
              catalog={catalog.state}
              minimum={draft.retain}
              update={(patch) =>
                change({
                  rules: draft.rules.map((item, i) => (i === index ? { ...item, ...patch } : item)),
                })
              }
              remove={() => change({ rules: draft.rules.filter((_, i) => i !== index) })}
            />
          ))}
        </SettingsGroupCard>
      </fieldset>
      <div className="sticky bottom-0 flex flex-wrap items-center justify-end gap-3 bg-background py-3 text-ui-base">
        {status === "invalid" || status === "saveFailed" ? (
          <p role="alert" data-testid="round-compactor-error" className="flex-1 text-destructive">
            {invalidRule < 0 ? t(status) : t("invalidRule", invalidRule + 1)}
          </p>
        ) : status === "saved" || status === "dirty" ? (
          <span
            role="status"
            data-testid={status === "saved" ? "round-compactor-saved" : undefined}
            className="text-foreground-subtle"
          >
            {t(status)}
          </span>
        ) : null}
        <Button size="lg" type="submit" disabled={saving} data-testid="round-compactor-save">
          {t(saving ? "common.saving" : "common.save")}
        </Button>
      </div>
    </form>
  );
}

type RouteOption = { id: string; label: string };

function RoutePicker({
  field,
  value,
  options,
  loaded,
  onSelect,
}: {
  field: "provider" | "model";
  value: string;
  options: RouteOption[];
  loaded: boolean;
  onSelect: (id: string) => void;
}) {
  const t = useLabels();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const choices = [
    { id: "*", label: t(field === "provider" ? "anyProvider" : "anyModel") },
    ...options,
  ];
  const selected = choices.find((choice) => choice.id === value);
  const manual = query.trim();
  const choose = (id: string) => {
    onSelect(id);
    setOpen(false);
    setQuery("");
  };
  return (
    <div className="min-w-0 space-y-1.5">
      <span>{t(field)}</span>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          setQuery("");
        }}
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            aria-label={t(field)}
            data-route={field}
            data-route-id={value}
            title={value}
            className="w-full min-w-0 justify-between font-normal"
          >
            <span className="truncate">{selected?.label || value || t("choose")}</span>
            <ChevronDown className="size-3.5 shrink-0" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 max-w-[calc(100vw-2rem)] p-0">
          <Command>
            <CommandInput placeholder={t("searchId")} value={query} onValueChange={setQuery} />
            <CommandList>
              {choices.map(({ id, label }) => (
                <CommandItem
                  key={id}
                  value={id}
                  keywords={[label]}
                  data-route-option={id}
                  data-checked={value === id}
                  onSelect={() => choose(id)}
                >
                  <span className="min-w-0 truncate">{label}</span>
                  {id !== label && (
                    <span className="truncate text-ui-caption text-foreground-subtle">{id}</span>
                  )}
                </CommandItem>
              ))}
              {manual && !choices.some(({ id }) => id === manual) && (
                <CommandItem value={manual} onSelect={() => choose(manual)}>
                  <span className="truncate">
                    {t("manualId")} {manual}
                  </span>
                </CommandItem>
              )}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {loaded && value && !selected && (
        <p className="text-ui-caption text-foreground-subtle">{t("notListed")}</p>
      )}
    </div>
  );
}

function RuleEditor({
  index,
  rule,
  catalog,
  minimum,
  update,
  remove,
}: {
  index: number;
  rule: Rule;
  catalog: ProviderSettingsRead["state"];
  minimum: number;
  update: (patch: Partial<Rule>) => void;
  remove: () => void;
}) {
  const t = useLabels();
  const providers = catalog.status === "ready" ? catalog.view.providers : [];
  const modelIds = (provider: string) =>
    new Set<string>(
      providers
        .filter((item) => provider === "*" || item.providerId === provider)
        .flatMap((item) => item.models.map((model) => model.modelId)),
    );
  return (
    <div data-round-rule="" className="space-y-3 border-t border-border px-4 py-3 text-ui-base">
      <div className="flex items-center gap-2">
        <span className="mr-auto font-medium">{t("rule", index + 1)}</span>
        <Switch
          checked={rule.enabled}
          aria-label={t("rule", index + 1)}
          onCheckedChange={(enabled) => update({ enabled })}
        />
        <Button
          variant="ghost"
          type="button"
          size="icon"
          data-remove-rule=""
          aria-label={`${t("common.delete")} ${t("rule", index + 1)}`}
          onClick={remove}
        >
          <Trash2 />
        </Button>
      </div>
      <div className="grid gap-3 @2xl:grid-cols-2">
        <div className="grid min-w-0 gap-3 @sm:grid-cols-2">
          <RoutePicker
            field="provider"
            value={rule.provider}
            loaded={catalog.status === "ready"}
            options={providers.map((provider) => ({
              id: provider.providerId,
              label: getProviderFormLabel(provider),
            }))}
            onSelect={(provider) => {
              if (provider === rule.provider) return;
              const keep = rule.model === "*" || modelIds(provider).has(rule.model);
              update({ provider, model: keep ? rule.model : "" });
            }}
          />
          <RoutePicker
            field="model"
            value={rule.model}
            loaded={catalog.status === "ready"}
            options={Array.from(modelIds(rule.provider), (id) => ({ id, label: id }))}
            onSelect={(model) => update({ model })}
          />
        </div>
        <div className="grid min-w-0 grid-cols-3 gap-2">
          {(["limit", "retain", "trigger"] as const).map((key) => (
            <label className="flex min-w-0 flex-col justify-between gap-1.5" key={key}>
              <span>{t(key === "retain" ? "minimum" : key)}</span>
              <Input
                className="tabular-nums compact-web:text-mobile-input-safe"
                type="number"
                name={key}
                min={1}
                max={100000}
                value={Number.isNaN(rule[key]) ? "" : (rule[key] ?? "")}
                placeholder={
                  key === "retain" && Number.isFinite(minimum) ? String(minimum) : undefined
                }
                onChange={(event) =>
                  update({
                    [key]:
                      key === "retain" && event.currentTarget.value === ""
                        ? undefined
                        : event.currentTarget.valueAsNumber,
                  })
                }
              />
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}
