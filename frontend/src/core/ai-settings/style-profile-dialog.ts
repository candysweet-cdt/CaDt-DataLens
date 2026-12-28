// style-profile-dialog.ts：两个设置入口共用的本机表达习惯只读视图。
// 每次打开时重新计算，不显示会话标识、消息或低频候选。
import {createButton, openModal} from '../ui/public.ts';
import {behaviorProfileText} from './suggestion-behavior.ts';
import {suggestionStyleSummary} from './suggestion-style.ts';

export function showStyleProfile() {
    const {count, habits, words, scenes, feedback} = suggestionStyleSummary();
    const body = document.createElement('div');
    body.style.cssText = 'max-height:60vh;overflow:auto;line-height:1.65;overflow-wrap:anywhere';
    function section(title: string, detail: string) {
        const heading = document.createElement('strong');
        heading.textContent = title;
        const text = document.createElement('div');
        text.className = 'set-desc';
        text.style.marginBottom = '14px';
        text.textContent = detail;
        body.append(heading, text);
    }
    section('本机样本 · ' + count + ' / 200 条', count
        ? '以下是跨会话的整体习惯。预测时还会结合当前会话和对话场景。'
        : '暂无有效样本。开启「预测下一句」和「表达习惯学习」后，直接发送的手写短消息会参与学习。');
    if (count) {
        section('整体表达习惯', habits.join(' · ') || '暂时没有稳定的表达偏好。');
        section('已学短语 · ' + words.length + ' / 50', words.map(w => '“' + w + '”').join('  ')
            || '中文短语至少在 3 条不同消息中出现后才会收录。');
        section('对话场景', scenes.map(x => x.name + ' ' + x.count + ' 条').join(' · '));
    }
    if (feedback.length) section('采纳反馈对特征权重的调整（百分点）', feedback.join(' · '));
    const behavior = behaviorProfileText();
    section('行为偏好 · 按近期选择加权', behavior.join('；') || '暂无统计。开启用户行为学习后，明确回复选择题才会记录。');
    const close = createButton({label: '关闭', variant: 'primary', onClick: () => dialog.close()});
    const dialog = openModal({id: 'ai-style-profile', mask: 'auto', tier: 'modal'},
        {title: '已学习的表达习惯与行为偏好', body, footer: [close]});
}
