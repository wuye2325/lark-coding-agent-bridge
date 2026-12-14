export type CardIconToken =
  | 'down-small-ccm_outlined'
  | 'done_outlined'
  | 'check_outlined'
  | 'warning_outlined'
  | 'time_outlined'
  | 'stop_outlined'
  | 'refresh_outlined'
  | 'folder_outlined'
  | 'edit_outlined'
  | 'setting_outlined'
  | 'info_outlined'
  | 'delete_outlined'
  | 'chat-history_outlined'
  | 'add_outlined'
  | 'list-check_outlined'
  | 'send_outlined';

export const HR: object = { tag: 'hr' };

export function standardIcon(
  token: CardIconToken,
  color?: string,
  size?: string,
): object {
  return {
    tag: 'standard_icon',
    token,
    ...(color ? { color } : {}),
    ...(size ? { size } : {}),
  };
}

export function cardBody(elements: object[]): {
  direction: 'vertical';
  vertical_spacing: string;
  padding: string;
  elements: object[];
} {
  return {
    direction: 'vertical',
    vertical_spacing: '12px',
    padding: '12px 12px 12px 12px',
    elements,
  };
}

export function calloutBox(
  tone: 'grey' | 'red' | 'orange',
  elements: object[],
): object {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    background_style: `${tone}-50`,
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        padding: '8px 12px 8px 12px',
        elements,
      },
    ],
  };
}

export function panelHeader(titleMd: string, quiet = false): object {
  return {
    title: { tag: 'markdown', content: titleMd },
    vertical_align: 'center',
    padding: quiet ? '2px 4px 2px 4px' : '4px 8px 4px 8px',
    icon: standardIcon('down-small-ccm_outlined', 'grey', quiet ? '14px 14px' : '16px 16px'),
    icon_position: 'right',
    icon_expanded_angle: -180,
  };
}

export function collapsibleSection(opts: {
  title: string;
  expanded: boolean;
  tone?: 'grey' | 'quiet';
  elements: object[];
}): object {
  const tone = opts.tone ?? 'grey';
  if (tone === 'quiet') {
    return {
      tag: 'collapsible_panel',
      expanded: opts.expanded,
      header: panelHeader(opts.title, true),
      vertical_spacing: '6px',
      padding: '4px 4px 4px 4px',
      elements: opts.elements,
    };
  }
  return {
    tag: 'collapsible_panel',
    expanded: opts.expanded,
    background_color: 'grey-50',
    header: panelHeader(opts.title),
    border: { color: 'grey', corner_radius: '6px' },
    vertical_spacing: '8px',
    padding: '8px 8px 8px 8px',
    elements: opts.elements,
  };
}

export function formActionRow(submitCmd: string, cancelCmd: string): object {
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: 'small',
    columns: [
      {
        tag: 'column',
        width: 'auto',
        elements: [
          {
            tag: 'button',
            name: 'submit_btn',
            text: { tag: 'plain_text', content: '提交' },
            type: 'primary_filled',
            size: 'small',
            icon: standardIcon('check_outlined'),
            form_action_type: 'submit',
            behaviors: [{ type: 'callback', value: { cmd: submitCmd } }],
          },
        ],
      },
      {
        tag: 'column',
        width: 'auto',
        elements: [
          {
            tag: 'button',
            name: 'cancel_btn',
            text: { tag: 'plain_text', content: '取消' },
            size: 'small',
            behaviors: [{ type: 'callback', value: { cmd: cancelCmd } }],
          },
        ],
      },
    ],
  };
}
