import type { TenantBrand } from '../config/schema';
import { calloutBox, cardBody, formActionRow, HR, standardIcon } from './cardkit-primitives';

function maskAppId(id: string): string {
  if (id.length < 12) return id;
  return `${id.slice(0, 13)}****${id.slice(-2)}`;
}

export interface CurrentInfo {
  appId: string;
  botName?: string;
  tenant: TenantBrand;
}

export function accountCurrentCard(info: CurrentInfo): object {
  return {
    schema: '2.0',
    config: { summary: { content: '当前应用' } },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: '当前应用' },
      icon: standardIcon('setting_outlined', 'blue'),
    },
    body: cardBody([
      calloutBox('grey', [
        {
          tag: 'markdown',
          content: [
            `**App ID**: \`${maskAppId(info.appId)}\``,
            `**Bot 名**: ${info.botName ?? '(未知)'}`,
            `**Tenant**: ${info.tenant}`,
          ].join('\n'),
        },
      ]),
      HR,
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '更换凭据' },
        type: 'primary',
        size: 'small',
        icon: standardIcon('edit_outlined', 'blue'),
        behaviors: [{ type: 'callback', value: { cmd: 'account.change' } }],
      },
    ]),
  };
}

export interface FormCardOpts {
  initialTenant?: TenantBrand;
  prefillAppId?: string;
  errorMessage?: string;
}

export function accountFormCard(opts: FormCardOpts = {}): object {
  const { initialTenant = 'feishu', prefillAppId, errorMessage } = opts;
  const bodyElements: object[] = [];
  if (errorMessage) {
    bodyElements.push(
      calloutBox('red', [
        {
          tag: 'markdown',
          content: `<font color='red'>**校验失败**</font>：${errorMessage}`,
        },
      ]),
    );
  }
  bodyElements.push({
    tag: 'form',
    name: 'account_form',
    elements: [
      {
        tag: 'input',
        name: 'app_id',
        label: { tag: 'plain_text', content: 'App ID' },
        placeholder: { tag: 'plain_text', content: 'cli_xxxxxxxxxxxx' },
        ...(prefillAppId ? { default_value: prefillAppId } : {}),
        required: true,
      },
      {
        tag: 'input',
        name: 'app_secret',
        input_type: 'password',
        label: { tag: 'plain_text', content: 'App Secret' },
        placeholder: { tag: 'plain_text', content: '32 位字符串' },
        // Never prefill secret — even on validation retry. Pre-filled secrets
        // can leak into Lark's server-side card cache.
        required: true,
      },
      { tag: 'markdown', content: '**Tenant**' },
      {
        tag: 'select_static',
        name: 'tenant',
        initial_option: initialTenant,
        options: [
          { text: { tag: 'plain_text', content: 'Feishu (国内)' }, value: 'feishu' },
          { text: { tag: 'plain_text', content: 'Lark (海外)' }, value: 'lark' },
        ],
      },
      formActionRow('account.submit', 'account.cancel'),
    ],
  });

  return {
    schema: '2.0',
    config: { summary: { content: '更换凭据' } },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: '更换凭据' },
      icon: standardIcon('edit_outlined', 'blue'),
    },
    body: cardBody(bodyElements),
  };
}

export function accountValidatingCard(): object {
  return {
    schema: '2.0',
    config: { summary: { content: '正在校验...' } },
    header: {
      template: 'wathet',
      title: { tag: 'plain_text', content: '正在校验凭据' },
      icon: standardIcon('refresh_outlined', 'blue'),
    },
    body: cardBody([{ tag: 'markdown', content: '请稍候，正在校验 App ID 与 App Secret...' }]),
  };
}

export function accountSuccessCard(info: CurrentInfo): object {
  return {
    schema: '2.0',
    config: { summary: { content: '已保存' } },
    header: {
      template: 'green',
      title: { tag: 'plain_text', content: '凭据已保存' },
      icon: standardIcon('done_outlined', 'green'),
    },
    body: cardBody([
      calloutBox('grey', [
        {
          tag: 'markdown',
          content: [
            `**App ID**: \`${maskAppId(info.appId)}\``,
            info.botName ? `**Bot 名**: ${info.botName}` : '',
            `**Tenant**: ${info.tenant}`,
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ]),
      {
        tag: 'markdown',
        content:
          '正在用新凭据重连 WebSocket...\n' +
          "<font color='orange'>如果新 bot 不在此群，后续消息将由新 bot 接管，老 bot 不会再回复。</font>",
      },
    ]),
  };
}

export function accountFailureCard(reason: string): object {
  return {
    schema: '2.0',
    config: { summary: { content: '校验失败' } },
    header: {
      template: 'red',
      title: { tag: 'plain_text', content: '校验失败' },
      icon: standardIcon('warning_outlined', 'red'),
    },
    body: cardBody([
      calloutBox('red', [{ tag: 'markdown', content: `\`${reason}\`` }]),
      {
        tag: 'markdown',
        content: '请检查 App ID 和 Secret 是否正确，重发 `/account change` 重试。',
      },
    ]),
  };
}

export function accountCancelledCard(): object {
  return {
    schema: '2.0',
    config: { summary: { content: '已取消' } },
    header: {
      template: 'grey',
      title: { tag: 'plain_text', content: '已取消' },
      icon: standardIcon('stop_outlined', 'grey'),
    },
    body: cardBody([{ tag: 'markdown', content: '已取消，未做任何修改。' }]),
  };
}
