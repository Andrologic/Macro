import React from 'react';
import { cn } from '../../utils/cn';

export const errorMessage = (error: unknown): string => {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
};

export const ErrorText: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <p role="alert" className={cn('text-xs text-destructive', className)}>{children}</p>
);
