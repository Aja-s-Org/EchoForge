import { LogoMark, Wordmark } from './Logo';
import { TabIcon } from './icons';

export function Header({ fileCount }: { fileCount: number }) {
  const files =
    fileCount === 0 ? 'no files yet' : `${fileCount} ${fileCount === 1 ? 'file' : 'files'}`;
  return (
    <header className="site-header">
      <div className="site-header-inner">
        <a href="#/" className="brand" aria-label="EchoForge home">
          <LogoMark />
          <Wordmark />
        </a>
        <div className="header-tools">
          <div className="tab-pill" title="Files are tracked per browser tab">
            <TabIcon size={16} />
            <span>This tab · {files}</span>
          </div>
        </div>
      </div>
    </header>
  );
}
