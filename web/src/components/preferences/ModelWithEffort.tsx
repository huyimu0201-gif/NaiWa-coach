import { useEffect, useState, type ComponentProps } from 'react';
import { modelDetail, reasoningLevels, recommendedModel } from '@/lib/teacherSetup';
import type { DoctorEntry, SettingsConfig } from '@/lib/types';
import { ModelCombobox } from './ModelCombobox';
import { sameEndpoint } from './modelPrivacy';

const labels: Record<string, [string, string]> = {
  minimal: ['极低', 'Minimal'], low: ['低', 'Low'], medium: ['中', 'Medium'],
  high: ['高', 'High'], xhigh: ['极高', 'Extra high'], max: ['最高', 'Maximum'],
};

// Both the test and the save use this exact route. A selection belongs only to
// this model at this endpoint, even while a new provider scan is in flight.
export function useModelEffort(
  provider: string, model: string, info?: DoctorEntry, saved?: SettingsConfig, endpoint = '',
) {
  const savedUrl = provider === 'openai' ? saved?.base_url : provider === 'anthropic' ? saved?.anthropic_url : undefined;
  const savedLevel = saved?.core === provider && (!savedUrl || sameEndpoint(endpoint, savedUrl))
    && (saved.core_model?.trim() || recommendedModel(info)) === model ? saved.core_effort || '' : '';
  const levels = reasoningLevels(provider, model, info, savedLevel);
  const detail = provider === 'agy' ? modelDetail(info, model) : undefined;
  const variant = Object.entries(detail?.effort_models ?? {}).find(([key, id]) => id === model && levels.includes(key))?.[0];
  const target = JSON.stringify([provider, endpoint, model, savedLevel]);
  const [selection, setSelection] = useState<{ target: string; level: string } | null>(null);
  const requested = selection?.target === target ? selection.level : savedLevel || variant || '';
  const level = levels.includes(requested) ? requested : '';
  useEffect(() => {
    if (selection && selection.target !== target) setSelection(null);
    else if (selection && selection.level !== level) setSelection({ target, level });
  }, [selection, target, level]);
  return {
    levels,
    displayModel: variant ? detail?.id : undefined,
    draft: { core: provider, core_model: variant && detail ? detail.id : model, core_effort: level },
    onChange: (next: string) => setSelection({ target, level: next }),
  };
}

export function ModelWithEffort({ effort, effortTestId, ...model }: ComponentProps<typeof ModelCombobox> & {
  effort: ReturnType<typeof useModelEffort>;
  effortTestId: string;
}) {
  const zh = model.lang === 'zh';
  const { core_effort } = effort.draft;
  return (
    <div className="nw-model-effort">
      <ModelCombobox {...model} value={effort.displayModel ?? model.value} />
      {effort.levels.length > 0 && (
        <label className="nw-form-field nw-effort">
          <span>{zh ? '思考强度' : 'Reasoning effort'}</span>
          <select className="nw-form-input" data-testid={effortTestId} disabled={model.disabled}
            value={core_effort} onChange={e => effort.onChange(e.currentTarget.value)}>
            <option value="">{zh ? '默认' : 'Default'}</option>
            {effort.levels.map(level =>
              <option key={level} value={level}>{labels[level][zh ? 0 : 1]}</option>)}
          </select>
        </label>
      )}
    </div>
  );
}
