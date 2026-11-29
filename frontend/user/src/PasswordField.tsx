import { useState, type ComponentProps, type ReactNode } from 'react';
import { Eye, EyeOff } from 'lucide-react';

export function PasswordField({ label, description, id, ...input }: Omit<ComponentProps<'input'>, 'type'> & {
  id: string;
  label: string;
  description?: ReactNode;
}) {
  const [visible, setVisible] = useState(false);
  const action = (visible ? '隐藏' : '显示') + label;
  return <div className="password-field">
    <label htmlFor={id}>{label}</label>
    <div className="password-control">
      <input {...input} id={id} type={visible ? 'text' : 'password'} spellCheck={false} autoCapitalize="none" />
      <button type="button" className="icon-button" aria-controls={id} aria-label={action} title={action}
        onClick={() => setVisible((value) => !value)}>
        {visible ? <EyeOff size={17} aria-hidden="true" /> : <Eye size={17} aria-hidden="true" />}
      </button>
    </div>
    {description}
  </div>;
}
