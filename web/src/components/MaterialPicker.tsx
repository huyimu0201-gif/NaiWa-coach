import { useRef, useState } from 'react';
import { Files, FolderOpen, Loader2, Upload } from 'lucide-react';
import { useDropzone } from 'react-dropzone';
import { hasNativeFolderPicker, pickNativeFolder } from '@/lib/desktop';
import { MATERIAL_TYPES, selectMaterialFiles, type MaterialSelection } from '@/lib/materialSelection';
import type { Lang } from '@/lib/types';
import { toast } from '@/components/ui/sonner';
import '@/styles/student-start.css';

type PickerProps = {
  lang: Lang;
  variant: 'welcome' | 'library' | 'append' | 'drawer';
  appendTo?: string;
  disabled?: boolean;
  previous?: File[];
  onSelect: (selection: MaterialSelection) => void;
};

/** Native folder picks keep their original path for sync. Browser folders and
 * drag/drop use the same file selection pipeline as the multi-select dialog. */
export function MaterialPicker({ lang, variant, appendTo, previous, onSelect, disabled = false }: PickerProps) {
  const zh = lang === 'zh';
  const hero = variant === 'welcome';
  const folder = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);
  const [manualPath, setManualPath] = useState<string | null>(null);
  const readError = () => toast.error(zh ? '无法读取资料，请检查文件权限或重新选择。' : 'Could not read the files. Check access and try again.');

  function selectFiles(picked: File[]) {
    try {
      const { files, skipped } = selectMaterialFiles(picked, lang, previous);
      if (skipped) toast.info(zh ? `已略过 ${skipped} 个隐藏文件或不支持的文件。` : `Skipped ${skipped} hidden or unsupported files.`);
      onSelect({ files, appendTo });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }

  const picker = useDropzone({
    noClick: true, noKeyboard: true, noPaste: true, multiple: true,
    disabled: disabled || picking, onError: readError,
    onDrop: files => {
      selectFiles(files);
      picker.clearFiles();
    },
  });
  const blocked = disabled || picking || picker.isProcessing;
  async function chooseFolder() {
    if (!hasNativeFolderPicker()) {
      folder.current?.click();
      return;
    }
    setPicking(true);
    try {
      const path = await pickNativeFolder();
      if (path) onSelect({ folder: path, appendTo });
    } catch {
      setManualPath(current => current ?? '');
      toast.error(zh ? '选择器未能回复，请粘贴文件夹路径或重试。' : 'Folder picker unavailable. Paste the path or retry.');
    }
    finally { setPicking(false); }
  }

  const label = appendTo ? (zh ? `追加到「${appendTo}」` : `Add to “${appendTo}”`)
    : variant === 'library' ? (zh ? '拖入资料，新建课程' : 'Drop files to start a course')
      : (zh ? '把资料拖到这里' : 'Drop your materials here');
  const title = picker.isProcessing ? (zh ? '正在读取资料…' : 'Reading files…')
    : picker.isDragActive ? (zh ? '松开即可预览' : 'Drop to preview') : label;
  const fileButton = zh ? '选择文件' : 'Choose files';
  const dirButton = zh ? '选择文件夹' : 'Choose folder';

  return (
    <div {...picker.getRootProps({ role: 'group', 'aria-label': hero ? (zh ? '开始学习' : 'Start learning') : label })}
      className={'nw-material-picker nw-picker-' + variant}
      data-testid={variant + '-dropzone'} data-dragging={picker.isDragActive}>
      <input {...picker.getInputProps({ className: 'sr-only', style: undefined })}
        accept={MATERIAL_TYPES} aria-label={fileButton} data-testid={variant + '-files'} />
      {!hasNativeFolderPicker() && <input type="file" multiple hidden ref={folder} {...{ webkitdirectory: '' }}
        disabled={blocked} aria-label={dirButton} data-testid={variant + '-directory'}
        onChange={event => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          if (files.length) selectFiles(files);
        }} />}
      {hero ? (
        <div className="nw-student-heading">
          <h1>NaiWa <span>Coach</span></h1>
          <p>{zh ? <>你的专属<em>学习私教</em></> : <>Your personal <em>study tutor</em></>}</p>
        </div>
      ) : <div className="nw-picker-intro">
        <span className="nw-picker-symbol" aria-hidden>
          {picker.isProcessing ? <Loader2 className="animate-spin" /> : <Upload />}
        </span>
        <div>
          <strong aria-live="polite">{title}</strong>
          <p>{appendTo ? (zh ? '拖入文件或文件夹，保留已有学习进度。' : 'Drop files or folders. Your progress stays intact.')
              : (zh ? '支持多选 PDF、PPTX、DOCX 等文件' : 'Choose multiple PDF, PPTX or DOCX files')}</p>
        </div>
      </div>}
      <div className="nw-picker-actions">
        <button type="button" className="nw-btn primary" data-testid={hero ? 'welcome-import-btn' : variant + '-pick-files'}
          disabled={blocked} onClick={picker.open}><Files aria-hidden />{fileButton}</button>
        <button type="button" className="nw-btn" data-testid={variant === 'drawer' ? 'native-pick-folder-0' : variant + '-pick-folder'}
          disabled={blocked} onClick={chooseFolder}><FolderOpen aria-hidden />{dirButton}</button>
      </div>
      {manualPath !== null && <div className="nw-picker-actions">
        <label>{zh ? '资料文件夹路径' : 'Course folder path'}
          <input className="nw-input" value={manualPath} autoFocus onChange={e => setManualPath(e.target.value)} />
        </label>
        <button type="button" className="nw-btn" disabled={blocked || !manualPath.trim()}
          onClick={() => onSelect({ folder: manualPath.trim(), appendTo })}>
          {zh ? '使用此路径' : 'Use this path'}
        </button>
      </div>}
      {hero && <p className="nw-student-drop-hint" role="status">
        {picker.isProcessing ? <Loader2 className="animate-spin" aria-hidden /> : <Upload aria-hidden />}
        {picker.isDragActive || picker.isProcessing ? title
          : zh ? '可多选 PDF、PPTX、DOCX，或直接拖入文件和文件夹'
            : 'Choose multiple PDFs, slides or Word files, or drop files and folders here.'}
      </p>}
    </div>
  );
}
