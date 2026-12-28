import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { autoUpdate, flip, offset, shift, size, useFloating } from '@floating-ui/react-dom';
import { Check, ChevronDown, Sparkles } from 'lucide-react';
import type { DoctorEntry, Lang, ProviderPreset } from '@/lib/types';
import { detectedEmbeddings, modelOptions, recommendedModel } from '@/lib/teacherSetup';
import '@/styles/teacher-setup.css';

type Props = {
  lang: Lang;
  value: string;
  onChange: (value: string) => void;
  label: string;
  provider: string;
  info?: DoctorEntry;
  preset?: ProviderPreset;
  placeholder?: string;
  testId?: string;
  disabled?: boolean;
  embeddingsOnly?: boolean;
  required?: boolean;
};

export function ModelCombobox({
  lang, value, onChange, label, provider, info, preset, placeholder, testId, disabled, embeddingsOnly, required: mustChoose,
}: Props) {
  const zh = lang === 'zh';
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [active, setActive] = useState(-1);
  const { refs, floatingStyles } = useFloating({
    open,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(6), flip({ padding: 6 }), shift({ padding: 6 }),
      size({
        padding: 6,
        apply: ({ rects, elements, availableHeight }) => {
          elements.floating.style.width = `${rects.reference.width}px`;
          elements.floating.style.setProperty('--list-space', `${Math.max(0, availableHeight)}px`);
        },
      }),
    ],
  });
  const suggestions = embeddingsOnly
    ? detectedEmbeddings(info).map(id => ({ id, tag: zh ? '嵌入模型' : 'Embedding' }))
    : modelOptions(provider, info, preset, lang);
  const fallback = placeholder || (!embeddingsOnly && recommendedModel(info, preset)) || '';
  const required = mustChoose || (embeddingsOnly && provider === 'openai');
  const auto = required ? (zh ? '清空选择' : 'Clear selection') : zh ? '自动选择' : 'Automatic';
  const options = [
    { id: '', tag: fallback || (zh ? '使用服务默认设置' : 'Service default') },
    ...suggestions.filter(item => item.id.toLowerCase().includes(filter.toLowerCase())),
  ];
  const expanded = open && !disabled;

  useEffect(() => { setOpen(false); }, [provider, preset?.id, disabled]);
  useEffect(() => {
    if (expanded && active >= 0) {
      document.getElementById(`${id}-option-${active}`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [expanded, active, id]);

  function show() {
    setFilter('');
    setActive(value ? suggestions.findIndex(item => item.id === value) + 1 || -1 : 0);
    setOpen(true);
  }
  function choose(next: string) {
    onChange(next);
    setOpen(false);
    input.current?.focus({ preventScroll: true });
  }
  function handleKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    const key = event.key;
    if (key === 'Tab') { setOpen(false); return; }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      if (!open) show();
      else setActive(previous => key === 'ArrowDown'
        ? (previous + 1) % options.length : previous <= 0 ? options.length - 1 : previous - 1);
    } else if (open && (key === 'Escape' || key === 'Enter')) {
      event.preventDefault();
      event.stopPropagation(); // One Escape closes the list, the next closes settings.
      if (key === 'Enter' && options[active]) choose(options[active].id);
      else setOpen(false);
    } else if (open && active >= 0 && (key === 'Home' || key === 'End')) {
      event.preventDefault();
      setActive(key === 'Home' ? 0 : options.length - 1);
    }
  }

  return (
    <div className="nw-form-field nw-model" data-open={expanded || undefined}>
      <label htmlFor={id}>{label}</label>
      <div className="nw-model-input" ref={refs.setReference}>
        <input ref={input} id={id} className="nw-form-input" data-testid={testId}
          type="text" role="combobox" autoComplete="off" spellCheck={false} disabled={disabled}
          aria-expanded={expanded} aria-autocomplete="list" aria-controls={expanded ? `${id}-list` : undefined}
          aria-activedescendant={expanded && options[active] ? `${id}-option-${active}` : undefined}
          value={value} onClick={() => { if (!open) show(); }} onBlur={() => setOpen(false)}
          onKeyDown={handleKey} onChange={event => {
            const typed = event.currentTarget.value;
            onChange(typed);
            setFilter(typed.trim());
            setOpen(true);
            setActive(-1); // Enter must also accept a typed, unlisted model.
          }}
          placeholder={placeholder || (fallback ? `${auto} · ${fallback}` : zh ? '自动选择，也可手填' : 'Automatic or type to enter')} />
        <button type="button" className="nw-model-toggle" tabIndex={-1} disabled={disabled}
          aria-label={zh ? '展开或收起推荐模型' : 'Toggle suggested models'}
          aria-expanded={expanded} onMouseDown={event => event.preventDefault()}
          onClick={() => {
            input.current?.focus({ preventScroll: true });
            if (open) setOpen(false);
            else show();
          }}>
          <ChevronDown size={16} aria-hidden />
        </button>
      </div>
      {expanded && (
        <div className="nw-model-list" ref={refs.setFloating} style={floatingStyles}
          id={`${id}-list`} role="listbox" aria-label={label} onMouseDown={event => event.preventDefault()}>
          {options.map(({ id: model, tag }, i) => (
            <div key={model} id={`${id}-option-${i}`} role="option" aria-selected={model === value}
              data-active={i === active || undefined} onClick={() => choose(model)}>
              <span>{!model && <Sparkles size={14} aria-hidden />}{model || auto}</span>
              <small>{tag}</small>
              {model === value && <Check size={15} aria-hidden />}
            </div>
          ))}
          <div className="nw-model-hint" role="presentation">
            {required ? (zh ? '请选择模型，也可以直接输入。' : 'Choose a model or type a name.')
              : zh ? '留空自动选择，也可以直接输入。' : 'Leave blank for automatic selection or type a name.'}
          </div>
        </div>
      )}
    </div>
  );
}
