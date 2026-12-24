/**
 * Widget iframe document (`srcdoc`) builder and iframe attribute helper.
 *
 * The Widget channel is opt-in and off by default in v0.1; this module is not
 * imported by the native catalog or the default client bundle. It builds a
 * self-contained document with CSP meta, a per-document token handshake and a
 * MessageChannel RPC bridge exposing `window.iuiPlus` (and optional
 * `window.openai` alias) inside the opaque-origin iframe.
 */
import type { WidgetProgram } from '../shared/types';
import { buildWidgetCsp, WIDGET_SANDBOX, type WidgetCspOptions } from './csp';

export interface WidgetSrcdocOptions {
  readonly token: string;
  readonly widgetId: string;
  readonly sessionId: string;
  readonly artifactId: string;
  readonly revision: number;
  readonly title?: string;
  readonly placement?: string;
  readonly csp?: WidgetCspOptions;
}

export interface WidgetIframeAttributes {
  readonly sandbox: typeof WIDGET_SANDBOX;
  readonly srcDoc: string;
  readonly title: string;
  readonly referrerPolicy: 'no-referrer';
  readonly allow: '';
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const BASE_CSS = `
html,body{margin:0;padding:0;background:transparent;color:#191919;font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
@media (prefers-color-scheme: dark){html,body{color:#efefef}}
#iui-root{min-height:1px}
`;

export function isValidWidgetToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Prevent an embedded script from closing its own `<script>` element. */
export function escapeInlineScript(code: string): string {
  return code.replace(/<\/(script)/gi, '<\\/$1');
}

function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Bootstrap script running inside the iframe: token handshake + MessageChannel RPC UI. */
export function buildWidgetBootstrapScript(token: string, context: Record<string, unknown>): string {
  return `(function(){
'use strict';
var TOKEN=${jsonForScript(token)};
var CONTEXT=${jsonForScript(context)};
var port=null;
var pending=new Map();
var nextId=1;
var stateListeners=[];
function sendRequest(method,params){
  if(!port){return Promise.reject(new Error('bridge not ready'));}
  return new Promise(function(resolve,reject){
    var id='r'+(nextId++);
    pending.set(id,{resolve:resolve,reject:reject});
    port.postMessage({type:'iui:request',id:id,method:method,params:params||{}});
  });
}
var api={
  version:'1.0',
  artifact:CONTEXT.artifact,
  toolInput:CONTEXT.toolInput||null,
  toolOutput:CONTEXT.toolOutput||null,
  toolMeta:CONTEXT.toolMeta||null,
  host:CONTEXT.host||{},
  state:{
    get:function(){return sendRequest('state.get',{});},
    patch:function(partial){return sendRequest('state.patch',{partial:partial||{}});},
    subscribe:function(fn){if(typeof fn==='function')stateListeners.push(fn);return function(){stateListeners=stateListeners.filter(function(x){return x!==fn;});};}
  },
  requestDisplayMode:function(mode){return sendRequest('requestDisplayMode',{mode:String(mode)});},
  sendPrompt:function(text,opts){return sendRequest('sendPrompt',{text:String(text),opts:opts||{}});},
  invokeAction:function(actionId,args,opts){return sendRequest('invokeAction',{actionId:String(actionId),args:args||{},opts:opts||{}});},
  openLink:function(url){return sendRequest('openLink',{url:String(url)});},
  copyText:function(text){return sendRequest('copyText',{text:String(text)});},
  updateContext:function(summary){return sendRequest('updateContext',{summary:String(summary)});},
  notifyHeight:function(px){return sendRequest('notifyHeight',{px:Number(px)});}
};
api.openai={
  toolInput:api.toolInput,
  toolOutput:api.toolOutput,
  toolResponseMetadata:api.toolMeta,
  get widgetState(){return api.state.get();},
  setWidgetState:function(value){return api.state.patch(value||{});},
  callTool:function(name,args){return api.invokeAction(String(name),args||{});},
  sendFollowUpMessage:function(args){return api.sendPrompt(args&&args.prompt?String(args.prompt):'');},
  requestDisplayMode:function(args){return api.requestDisplayMode(args&&args.mode?String(args.mode):'inline');},
  openExternal:function(args){return api.openLink(args&&args.href?String(args.href):String(args||''));},
  notifyIntrinsicHeight:function(px){return api.notifyHeight(px);}
};
Object.defineProperty(window,'iuiPlus',{value:api,writable:false,configurable:false});
Object.defineProperty(window,'openai',{value:api.openai,writable:false,configurable:false});
function onMessage(event){
  var data=event&&event.data;
  if(!data||typeof data!=='object'||data.type!=='iui:init')return;
  if(event.source!==window.parent)return;
  if(data.token!==TOKEN)return;
  if(!data.port||typeof data.port.postMessage!=='function')return;
  port=data.port;
  port.onmessage=function(ev){
    var msg=ev&&ev.data;
    if(!msg||typeof msg!=='object')return;
    if(msg.type==='iui:response'){
      var entry=pending.get(msg.id);
      if(!entry)return;
      pending.delete(msg.id);
      if(msg.ok){entry.resolve(msg.result);}else{entry.reject(new Error((msg.error&&msg.error.message)||'request failed'));}
    }else if(msg.type==='iui:event'&&msg.event==='state'){
      stateListeners.forEach(function(fn){try{fn(msg.value);}catch(e){}});
    }
  };
  window.removeEventListener('message',onMessage);
  window.parent.postMessage({type:'iui:ready',token:TOKEN,protocol:1},'*');
}
window.addEventListener('message',onMessage);
})();`;
}

/** Build the complete srcdoc for one validated WidgetProgram. */
export function buildWidgetSrcdoc(program: WidgetProgram, options: WidgetSrcdocOptions): string {
  if (!program || program.kind !== 'widget') throw new Error('widget program required');
  if (!isValidWidgetToken(options.token)) throw new Error('invalid widget token');
  const fields = program.fields;
  const title = escapeHtml(options.title ?? fields.title);
  const csp = buildWidgetCsp(options.csp);
  const styles = `${BASE_CSS}\n${fields.css ?? ''}`;
  const context = {
    artifact: {
      id: options.artifactId, revision: options.revision, title: fields.title,
      placement: options.placement ?? 'inline',
    },
    toolInput: null,
    toolOutput: null,
    toolMeta: null,
    host: {
      theme: 'auto', locale: 'en', displayMode: 'inline', platform: 'web',
    },
  };
  const bootstrap = buildWidgetBootstrapScript(options.token, context);
  const functions = typeof fields.jsFunctions === 'string' && fields.jsFunctions.length > 0
    ? `\n<script>${escapeInlineScript(fields.jsFunctions)}</script>`
    : '';
  const expressions = Array.isArray(fields.jsExpressions) && fields.jsExpressions.length > 0
    ? `\n<script>${escapeInlineScript(fields.jsExpressions.join('\n'))}</script>`
    : '';
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    `<style>${escapeInlineStyle(styles)}</style>`,
    '</head>',
    '<body>',
    `<div id="iui-root">${fields.html}</div>`,
    `<script>${escapeInlineScript(bootstrap)}</script>`,
    functions,
    expressions,
    '</body>',
    '</html>',
  ].join('\n');
}

function escapeInlineStyle(css: string): string {
  return css.replace(/<\/(style)/gi, '<\\/$1');
}

/** Build iframe attributes; `sandbox` is fixed to `allow-scripts` only. */
export function widgetIframeAttributes(program: WidgetProgram, options: WidgetSrcdocOptions): WidgetIframeAttributes {
  return {
    sandbox: WIDGET_SANDBOX,
    srcDoc: buildWidgetSrcdoc(program, options),
    title: options.title ?? program.fields.title,
    referrerPolicy: 'no-referrer',
    allow: '',
  };
}
