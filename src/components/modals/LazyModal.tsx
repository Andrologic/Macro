import React, { lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';

interface LazyModalProps<P extends object> {
  load: () => Promise<{ default: React.FC<P> }>;
  modalProps: P;
  title: string;
  onClose: () => void;
}

function ModalError({ title, onClose, onRetry }: {
  title: string;
  onClose: () => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog title={title} onClose={onClose}
      panelClassName="flex w-full max-w-sm flex-col gap-4 rounded-xl border border-border bg-card p-5 text-card-foreground shadow-2xl">
      <h2 className="font-semibold">{title} — {t('common.error', 'Error')}</h2>
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>{t('common.close', 'Close')}</Button>
        <Button onClick={onRetry}>{t('common.retry', 'Retry')}</Button>
      </div>
    </Dialog>
  );
}

export class LazyModal<P extends object> extends React.Component<LazyModalProps<P>> {
  state = { failed: false, Modal: lazy(this.props.load) };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  private retry = () => {
    // React.lazy caches rejected imports for the lifetime of the lazy component.
    this.setState({ failed: false, Modal: lazy(this.props.load) });
  };

  render() {
    const { title, onClose, modalProps } = this.props;
    const { failed, Modal } = this.state;
    if (failed) return <ModalError title={title} onClose={onClose} onRetry={this.retry} />;
    return <Suspense fallback={null}><Modal {...modalProps} /></Suspense>;
  }
}
