import type { BrandRole, BrandState, DeckMeta, DeckState } from "@factory/core";
import { useCallback, useEffect, useId, useState } from "react";
import { api, send } from "./api";
import {
  BRAND_ROLES,
  type BrandBody,
  type BrandDraft,
  EMPTY_DRAFT,
  applyState,
  candidatePath,
  contrastNote,
  effectiveRoles,
  filePath,
  fontLabel,
  hexProblem,
  normalizeHex,
  readableOn,
  selectionFor,
} from "./presentation-ui";
import { errorMessage } from "./skills-ui";
import { useBlobUrl } from "./useBlobUrl";

export interface Applied {
  deck: DeckMeta;
  state: DeckState;
  brand: BrandState;
  warnings: string[];
}

interface Props {
  deck: DeckMeta;
  draft: BrandDraft;
  onDraft(next: BrandDraft): void;
  /** The worker is writing. The editor is read-only until it is done. */
  busy: boolean;
  onApplied(result: Applied): void;
}

/** The brand loaded from the server, with a way to load it again after a change. */
export function useBrand(deckId: string, reload: unknown): { brand: BrandState | null | undefined; error: string | null } {
  const [brand, setBrand] = useState<BrandState | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    api<{ brand: BrandState | null }>(`/api/presentations/${encodeURIComponent(deckId)}/brand`).then(
      (r) => !gone && (setBrand(r.brand), setError(null)),
      (err) => !gone && setError(errorMessage(err)),
    );
    return () => {
      gone = true;
    };
  }, [deckId, reload]);
  return { brand, error };
}

function Picture({ src, alt, dark = false }: { src: string; alt: string; dark?: boolean }) {
  const { url, failed } = useBlobUrl(src);
  return (
    <span className={`flex h-14 w-full items-center justify-center overflow-hidden rounded ${dark ? "bg-neutral" : "bg-white"}`}>
      {url ? <img src={url} alt={alt} className="max-h-12 max-w-full object-contain" /> : <span className="text-xs opacity-60">{failed ? "Cannot load" : "..."}</span>}
    </span>
  );
}

/** One picture to choose from. A real button, with a text label, so the choice never rests on colour or position alone. */
function Option({ pressed, label, onClick, disabled, children }: { pressed: boolean; label: string; onClick(): void; disabled: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={`flex min-w-0 flex-col gap-1 rounded-box border p-1.5 text-start text-xs transition ${pressed ? "border-primary ring-2 ring-primary" : "border-base-300 hover:border-base-content/40"} disabled:opacity-60`}
    >
      {children}
      <span className="flex items-center gap-1 break-all">
        {pressed ? <span aria-hidden="true">✓</span> : null}
        {label}
      </span>
    </button>
  );
}

function Card({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <section className="card card-border bg-base-100">
      <div className="card-body gap-3 p-4">
        <div>
          <h3 className="font-semibold">{title}</h3>
          {note ? <p className="text-xs opacity-70">{note}</p> : null}
        </div>
        {children}
      </div>
    </section>
  );
}

function ColourRow({ role, label, hint, saved, typed, chips, disabled, onType }: { role: BrandRole; label: string; hint: string; saved: string | null; typed: string | undefined; chips: string[]; disabled: boolean; onType(v: string): void }) {
  const id = useId();
  const value = typed ?? saved ?? "";
  const problem = typed === undefined ? null : hexProblem(role, typed);
  const shown = normalizeHex(value);
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={id} className="w-24 shrink-0 text-sm font-medium">
          {label}
        </label>
        <input
          type="color"
          aria-label={`${label} colour picker`}
          className="h-8 w-10 shrink-0 cursor-pointer rounded border border-base-300 bg-transparent p-0.5"
          value={shown ?? "#ffffff"}
          disabled={disabled}
          onChange={(e) => onType(e.target.value)}
        />
        <input
          id={id}
          dir="ltr"
          className={`input input-sm w-28 font-mono ${problem ? "input-error" : ""}`}
          value={value}
          maxLength={20}
          disabled={disabled}
          spellCheck={false}
          aria-invalid={problem !== null}
          aria-describedby={`${id}-help`}
          placeholder={role === "accent" ? "none" : "#rrggbb"}
          onChange={(e) => onType(e.target.value)}
        />
        <ul className="flex flex-wrap gap-1" aria-label={`Colours from the site for ${label}`}>
          {chips.map((hex) => (
            <li key={hex}>
              <button
                type="button"
                aria-pressed={shown === hex}
                aria-label={`${label}: ${hex}`}
                title={hex}
                disabled={disabled}
                onClick={() => onType(hex)}
                className={`h-6 w-6 rounded-full border border-base-content/30 text-[10px] ${shown === hex ? "ring-2 ring-primary ring-offset-1 ring-offset-base-100" : ""}`}
                style={{ background: hex, color: readableOn(hex) }}
              >
                {shown === hex ? "✓" : ""}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <p id={`${id}-help`} className={`ps-26 text-xs ${problem ? "text-error" : "opacity-60"}`}>
        {problem ?? hint}
      </p>
    </div>
  );
}

/** A quick sketch of the brand in the browser, so a choice shows at once. The real page comes from the skill when the person applies. */
function Sketch({ deckId, brand, draft }: { deckId: string; brand: BrandState; draft: BrandDraft }) {
  const roles = effectiveRoles(brand, draft);
  const paper = roles.paper ?? "#ffffff";
  const ink = roles.ink ?? "#000000";
  const primary = roles.primary ?? "#444444";
  const secondary = roles.accent ?? roles.secondary ?? "#888888";
  const logo = draft.logoClient !== undefined ? candidatePath(deckId, draft.logoClient) : brand.logos.client ? filePath(deckId, brand.logos.client) : null;
  const dark = draft.logoClientOnDark !== undefined ? candidatePath(deckId, draft.logoClientOnDark) : brand.logos.client_on_dark ? filePath(deckId, brand.logos.client_on_dark) : null;
  const hero = draft.hero !== undefined ? candidatePath(deckId, draft.hero) : brand.hero ? filePath(deckId, brand.hero) : null;
  const heroUrl = useBlobUrl(hero).url;
  const tagline = draft.tagline !== undefined ? draft.tagline : (brand.tagline ?? "");
  const heading = draft.fontHeading !== undefined ? brand.candidates.fonts.find((f) => f.id === draft.fontHeading)?.family : brand.fonts.heading.family;
  const body = draft.fontBody !== undefined ? brand.candidates.fonts.find((f) => f.id === draft.fontBody)?.family : brand.fonts.body.family;
  return (
    <figure className="space-y-2 text-sm" aria-label="Quick preview of the brand">
      <div className="overflow-hidden rounded-box border border-base-300" style={{ background: paper, color: ink }}>
        <div className="relative flex h-28 items-end p-3" style={{ background: heroUrl ? `linear-gradient(${primary}cc, ${primary}cc), url(${heroUrl}) center/cover` : `linear-gradient(135deg, ${primary}, ${secondary})`, color: readableOn(primary) }}>
          <span className="text-lg font-bold leading-tight" dir="auto" style={{ fontFamily: heading ? `"${heading}", sans-serif` : undefined }}>
            {tagline === "" ? "Cover" : tagline}
          </span>
        </div>
        <div className="space-y-2 p-3" style={{ fontFamily: body ? `"${body}", sans-serif` : undefined }}>
          <p dir="auto">Body text sample - the quick brown fox.</p>
          <p style={{ color: roles.muted ?? ink }}>Muted caption</p>
          <p>
            <span style={{ color: secondary, textDecoration: "underline" }}>Accent link</span>
          </p>
          <div className="flex items-center gap-2">
            <span className="h-4 flex-1 rounded-sm" style={{ background: primary }} />
            <span className="h-4 w-8 rounded-sm" style={{ background: secondary }} />
          </div>
        </div>
      </div>
      <div className="flex items-center gap-2">
        {logo ? <LogoChip src={logo} alt="Client logo" /> : null}
        {dark ? <LogoChip src={dark} alt="Client logo on dark" dark background={primary} /> : null}
      </div>
      <figcaption className="text-xs opacity-60">A quick sketch. The real page comes from the skill when you apply, and shows where each value came from.</figcaption>
    </figure>
  );
}

function LogoChip({ src, alt, dark = false, background }: { src: string; alt: string; dark?: boolean; background?: string }) {
  const { url } = useBlobUrl(src);
  return (
    <span className={`flex h-10 flex-1 items-center justify-center overflow-hidden rounded border border-base-300 p-1 ${dark ? "" : "bg-white"}`} style={dark ? { background: background ?? "#111" } : undefined}>
      {url ? <img src={url} alt={alt} className="max-h-8 max-w-full object-contain" /> : null}
    </span>
  );
}

/** The brand, as something to pick from. What is chosen is a draft until Apply, which saves it and makes the brand book page again. */
export function BrandEditor({ deck, draft, onDraft, busy, onApplied }: Props) {
  const [reload, setReload] = useState(0);
  const { brand, error } = useBrand(deck.id, reload);
  const [applying, setApplying] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const apply = useCallback(
    async (brandNow: BrandState, resetTemplate: boolean) => {
      const body = selectionFor(brandNow, draft);
      if (body === null) return;
      const payload: BrandBody = resetTemplate ? { ...body, resetTemplate: true } : body;
      setApplying(true);
      setProblem(null);
      try {
        const result = await send<Applied>("PUT", `/api/presentations/${encodeURIComponent(deck.id)}/brand`, payload);
        onDraft(EMPTY_DRAFT);
        setReload((n) => n + 1);
        onApplied(result);
      } catch (err) {
        setProblem(errorMessage(err));
        setReload((n) => n + 1);
      } finally {
        setApplying(false);
        setConfirming(false);
      }
    },
    [deck.id, draft, onDraft, onApplied],
  );

  if (error) return <div role="alert" className="alert alert-error text-sm">{error}</div>;
  if (brand === undefined) return <div className="py-10 text-center text-sm opacity-60">Loading...</div>;
  if (brand === null)
    return (
      <div className="rounded-box border border-dashed border-base-300 p-6 text-center text-sm opacity-70">
        The brand can be edited once the worker has built the brand book. Candidates from the site appear here then.
      </div>
    );

  const locked = busy || applying;
  const state = applyState(brand, draft);
  const roles = effectiveRoles(brand, draft);
  const note = contrastNote(roles);
  const { colours, logos, heroes, fonts } = brand.candidates;
  const chips = colours.map((c) => c.hex);
  const set = (patch: Partial<BrandDraft>) => onDraft({ ...draft, ...patch });
  const none = colours.length + logos.length + heroes.length + fonts.length === 0;

  return (
    <div className="@container space-y-3">
      {busy ? (
        <div role="alert" className="alert alert-warning alert-soft text-sm">
          The worker is writing the brand. Try again when it is done.
        </div>
      ) : null}
      {problem ? (
        <div role="alert" className="alert alert-error alert-soft text-sm">
          {problem}
        </div>
      ) : null}
      {none ? <p className="text-xs opacity-70">The worker has not saved anything it found on the site yet, so you can type colours and a tagline, but there are no logos, fonts or pictures to choose from.</p> : null}

      <div className="grid gap-3 @3xl:grid-cols-[minmax(0,1fr)_16rem]">
        <div className="order-2 min-w-0 space-y-3 @3xl:order-1">
          <Card title="Colours" note="Pick one measured on the site, use the picker, or type any #rrggbb.">
            {BRAND_ROLES.map((r) => (
              <ColourRow key={r.id} role={r.id} label={r.label} hint={r.hint} saved={brand.roles[r.id]} typed={draft.roles[r.id]} chips={chips} disabled={locked} onType={(v) => set({ roles: { ...draft.roles, [r.id]: v } })} />
            ))}
            <p role="status" className={`text-sm ${note.level === "warn" ? "text-warning" : "opacity-70"}`}>
              {note.level === "warn" ? "Warning: " : ""}
              {note.text}
            </p>
          </Card>

          <Card title="Logos" note="Candidates are what the worker found on the site. The Mantis logo is fixed.">
            <LogoPicker
              label="Client logo (on light)"
              deckId={deck.id}
              current={brand.logos.client}
              choices={logos.map((l) => l.id)}
              chosen={draft.logoClient}
              disabled={locked}
              onChoose={(id) => set({ logoClient: id })}
            />
            <LogoPicker
              label="Client logo (on dark)"
              deckId={deck.id}
              current={brand.logos.client_on_dark}
              choices={logos.map((l) => l.id)}
              chosen={draft.logoClientOnDark}
              disabled={locked}
              dark
              onChoose={(id) => set({ logoClientOnDark: id })}
            />
            {brand.logos.mantis ? (
              <div className="space-y-1">
                <p className="text-sm font-medium">Mantis logo (fixed)</p>
                <div className="w-28">
                  <Picture src={filePath(deck.id, brand.logos.mantis)} alt="Mantis logo" />
                </div>
              </div>
            ) : null}
          </Card>

          <Card title="Fonts, cover picture and tagline">
            <div className="grid gap-3 @lg:grid-cols-2">
              <FontSelect label="Heading font" current={brand.fonts.heading} fonts={fonts} chosen={draft.fontHeading} disabled={locked} onChoose={(id) => set({ fontHeading: id })} />
              <FontSelect label="Body font" current={brand.fonts.body} fonts={fonts} chosen={draft.fontBody} disabled={locked} onChoose={(id) => set({ fontBody: id })} />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-medium">Cover picture</p>
              {heroes.length === 0 && !brand.hero ? <p className="text-xs opacity-60">No picture from the site. The cover uses a gradient made from the brand colours.</p> : null}
              <ul className="grid grid-cols-2 gap-2 @lg:grid-cols-3">
                {brand.hero ? (
                  <li>
                    <Option pressed={draft.hero === undefined} label="Current" disabled={locked} onClick={() => set({ hero: undefined })}>
                      <Picture src={filePath(deck.id, brand.hero)} alt="Current cover picture" />
                    </Option>
                  </li>
                ) : null}
                {heroes.map((h) => (
                  <li key={h.id}>
                    <Option pressed={draft.hero === h.id} label={h.id.replace(/^hero-candidate-/, "Site picture ").replace(/\.[^.]+$/, "")} disabled={locked} onClick={() => set({ hero: h.id })}>
                      <Picture src={candidatePath(deck.id, h.id)} alt={h.id} />
                    </Option>
                  </li>
                ))}
              </ul>
            </div>
            <label className="block space-y-1">
              <span className="text-sm font-medium">Tagline</span>
              <input
                dir="auto"
                className="input input-sm w-full"
                value={draft.tagline ?? brand.tagline ?? ""}
                maxLength={200}
                disabled={locked}
                placeholder="None"
                onChange={(e) => set({ tagline: e.target.value })}
              />
              <span className="text-xs opacity-60">Shown on the cover. Leave it empty for none.</span>
            </label>
          </Card>
        </div>

        <aside className="order-1 min-w-0 @3xl:order-2">
          <div className="@3xl:sticky @3xl:top-2">
            <Sketch deckId={deck.id} brand={brand} draft={draft} />
          </div>
        </aside>
      </div>

      <div className="sticky bottom-0 z-10 space-y-1 rounded-box border border-base-300 bg-base-100 p-2 shadow">
        {state.problems.length > 0 ? (
          <p role="status" className="px-1 text-xs text-error">
            {state.problems[0]}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn btn-sm" disabled={locked || !state.changed} onClick={() => onDraft(EMPTY_DRAFT)}>
            Reset to the worker's version
          </button>
          <span className="flex-1" />
          {state.changed ? <span className="badge badge-warning">Unsaved changes</span> : null}
          <button type="button" className="btn btn-sm btn-primary" disabled={locked || !state.canApply} onClick={() => (deck.template_approved ? setConfirming(true) : void apply(brand, false))}>
            {applying ? <span className="loading loading-spinner loading-xs" aria-hidden="true" /> : null}
            {applying ? "Applying..." : "Apply"}
          </button>
        </div>
      </div>

      {confirming ? (
        <dialog className="modal modal-open" aria-labelledby="brand-reset-title">
          <div className="modal-box max-w-md space-y-3">
            <h2 id="brand-reset-title" className="text-lg font-bold">
              Change a brand with an approved template?
            </h2>
            <p className="text-sm">The template was built from the old brand. After this change it is no longer approved, and the worker builds it again from the new one. Your content is not touched.</p>
            <div className="modal-action">
              <button type="button" className="btn btn-sm" disabled={applying} onClick={() => setConfirming(false)}>
                Keep editing
              </button>
              <button type="button" className="btn btn-sm btn-primary" disabled={applying} onClick={() => void apply(brand, true)}>
                Change the brand
              </button>
            </div>
          </div>
        </dialog>
      ) : null}
    </div>
  );
}

function LogoPicker({ label, deckId, current, choices, chosen, disabled, dark = false, onChoose }: { label: string; deckId: string; current: string | null; choices: string[]; chosen: string | undefined; disabled: boolean; dark?: boolean; onChoose(id: string | undefined): void }) {
  return (
    <div className="space-y-1">
      <p className="text-sm font-medium">{label}</p>
      {current === null && choices.length === 0 ? <p className="text-xs opacity-60">None yet, and no candidate from the site.</p> : null}
      <ul className="grid grid-cols-2 gap-2 @lg:grid-cols-3">
        {current ? (
          <li>
            <Option pressed={chosen === undefined} label="Current" disabled={disabled} onClick={() => onChoose(undefined)}>
              <Picture src={filePath(deckId, current)} alt={`Current: ${label}`} dark={dark} />
            </Option>
          </li>
        ) : null}
        {choices.map((id) => (
          <li key={id}>
            <Option pressed={chosen === id} label={id.replace(/^logo-candidates\//, "").replace(/\.[^.]+$/, "")} disabled={disabled} onClick={() => onChoose(id)}>
              <Picture src={candidatePath(deckId, id)} alt={id} dark={dark} />
            </Option>
          </li>
        ))}
      </ul>
    </div>
  );
}

function FontSelect({ label, current, fonts, chosen, disabled, onChoose }: { label: string; current: { family: string | null; hasFile: boolean }; fonts: BrandState["candidates"]["fonts"]; chosen: string | undefined; disabled: boolean; onChoose(id: string | undefined): void }) {
  const id = useId();
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <select id={id} className="select select-sm w-full" value={chosen ?? ""} disabled={disabled} onChange={(e) => onChoose(e.target.value === "" ? undefined : e.target.value)}>
        <option value="">{fontLabel(current.family, current.hasFile)}</option>
        {fonts.map((f) => (
          <option key={f.id} value={f.id}>
            {f.family} {f.weight}
          </option>
        ))}
      </select>
    </div>
  );
}
