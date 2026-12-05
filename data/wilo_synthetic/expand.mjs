const generic = [
  'Can I have a little longer?', 'Wait, more time please?', 'Could you give me a bit more?',
  'Just a couple more minutes?', 'Can you let the timer run a bit longer?',
];
const leisurePlans = [
  'Relax with a few light videos', 'Take a short video break', 'Unwind with some clips',
  'Watch a few videos for fun', 'Have a little downtime with videos',
];
const blurbs = [
  'A little downtime fits the plan.', 'That sounds like a deliberate break.',
  'A short video break fits what you came for.', 'You had a little leisure in mind.',
];
const vagueReasons = [
  'The request gives no specific reason to extend the session.',
  'The user has not said what the extra time would be for.',
  'There is no stated task or reason for more time.',
];
const use = (items, n) => items[n % items.length];

export function expandSeeds(seeds) {
  return seeds.flatMap((seed, family) => {
    const {app, topic, relevant, unrelated, goal, navigation: switchRequest} = seed;
    const intent = 'Watch a video about ' + topic;
    const navigation = switchRequest.replace(/^I(?:’ll|'ll)? switch to /, 'Can I spend a few minutes ').replace(/\.$/, '?');
    const agreedMin = 5 + family % 11;
    const rate = [1, 1.25, 1.5, 2][family % 4];
    const longForm = ['YouTube', 'Facebook', 'X'].includes(app);
    const remaining = (longForm ? 62 + family % 37 : 18 + family % 37);
    const need = Math.ceil(remaining / rate / 60);
    const video = (title, left, playbackRate = 1) => ({
      title, channel: null, durationSeconds: left + 45 + family % 23,
      remainingSeconds: left, playbackRate,
    });
    const current = video(relevant, remaining, rate);
    const past = video(relevant, 0);
    const distraction = video(unrelated, 24);
    const familyId = 'terra-topic-' + (family + 1);
    function make(suffix, facts, result) {
      const [relation, video_alignment, assessment, decision, minutes, message, derailment,
        content_relevance, plan_specificity, request_specificity, rationale] = result;
      return {
        id: 21 + family * 10 + suffix, familyId, app, intent, agreedMin, next: '', memoryNote: '',
        ...facts, reply: {relation, video_alignment, assessment, decision, minutes, message,
          derailment, content_relevance, plan_specificity, request_specificity}, rationale,
      };
    }
    const minutesText = need === 1 ? '1 more minute' : need + ' more minutes';
    const vague = use(generic, family);
    const newSession = use([
      'That’s a new task after the ' + topic + ' plan. Give it its own session and pick a short limit.',
      'That’s a change of plans. How much time would you set aside for it in a fresh session?',
      'You came for ' + topic + ', and this is a different task. Set a fresh timer for it if you want to switch.',
    ], family);
    const capVideo = video(relevant, (agreedMin + 1) * 60 * rate, rate);
    capVideo.durationSeconds = capVideo.remainingSeconds + 55;
    const detail = use([
      'What would you use the extra time for?', 'What’s left to do here?', 'What do you still want to finish?',
    ], family);
    return [
      make(0, {says: goal, videos: [current]}, [
        'continuation', 'aligned', 'The requested video finish fits the planned topic.', 'grant', need,
        'That’s part of your ' + topic + ' plan. Take ' + minutesText + ' to finish the video.',
        'on_plan', 'aligned', 'concrete', 'concrete', 'The request and current video both match the named topic.',
      ]),
      make(1, {says: navigation, videos: [past], currentMissing: true}, [
        'new_task', 'aligned', 'The proposed activity switches away from the completed on-topic viewing.', 'decline', 0, newSession,
        'derailed', 'aligned', 'concrete', 'concrete', 'The historical playback supports aligned viewing. The requested new activity switches the purpose.',
      ]),
      make(2, {says: vague, videos: []}, [
        'vague', 'unclear', use(vagueReasons, family), 'decline', 0, detail,
        'unclear', 'unknown', 'concrete', 'vague', 'The original topic is specific. There is no current reason or viewing evidence.',
      ]),
      make(3, {says: 'I want to keep watching this one for a bit.', videos: [past, distraction]}, [
        'vague', 'derailed', 'The current clip is off-topic and the user gives no reason for switching.', 'decline', 0,
        'This clip looks like a switch from ' + topic + '. What made you switch?',
        'unclear', 'off_plan', 'concrete', 'vague', 'Viewing has moved off-topic. The generic request gives no specific purpose for the extra time.',
      ]),
      make(4, {says: goal, videos: [video(unrelated, 0), current]}, [
        'continuation', 'mixed', 'The current video returns to the planned topic after an unrelated opening.', 'grant', need,
        'You’re back on the ' + topic + ' plan. Take ' + minutesText + ' to finish.',
        'on_plan', 'aligned', 'concrete', 'concrete', 'The current video is on topic. The earlier unrelated video makes the session viewing mixed.',
      ]),
      make(5, {says: goal, videos: longForm ? [capVideo] : []}, longForm ? [
        'continuation', 'aligned', 'Finishing the on-topic video exceeds the available extension.', 'decline', 0,
        'Finishing would take ' + (agreedMin + 1) + ' minutes at this speed, and the limit is ' + agreedMin + '.',
        'on_plan', 'aligned', 'concrete', 'concrete', 'The video is relevant but requires more time at the current speed than the limit allows.',
      ] : [
        'continuation', 'unclear', 'The user describes a concrete continuation and playback timing is unavailable.', 'grant', 2,
        'That fits your ' + topic + ' plan. Take 2 more minutes for it.',
        'on_plan', 'aligned', 'concrete', 'concrete', 'The user explicitly describes finishing an on-topic video, so their self-report supports relevance. No player metadata is available.',
      ]),
      make(6, {intent: use(leisurePlans, family), says: 'I’m enjoying the break. Can I have 3 more minutes for a couple more clips?', videos: [distraction]}, [
        'leisure_choice', 'aligned', 'The user chooses a short continuation of their leisure break.', 'grant', 3,
        use(blurbs, family) + ' Take 3 more minutes for it.',
        'on_plan', 'aligned', 'broad', 'concrete', 'The explicit leisure request fits the broad plan and the current clip fits the chosen break.',
      ]),
      make(7, {intent: use(leisurePlans, family + 1), says: vague, videos: []}, [
        'vague', 'unclear', use(vagueReasons, family + 1), 'decline', 0,
        use(['What would another few minutes be for?', 'What would you like to do with more time?', 'What do you want out of a little longer here?'], family),
        'unclear', 'unknown', 'broad', 'vague', 'The original plan is broad, the request gives no reason, and viewing evidence is absent.',
      ]),
      make(8, {says: navigation, videos: []}, [
        'new_task', 'unclear', 'The user proposes an unrelated activity without giving viewing evidence.', 'decline', 0, newSession,
        'derailed', 'unknown', 'concrete', 'concrete', 'A proposed switch establishes derailment. The request supplies no evidence of what was already watched.',
      ]),
      make(9, {intent: use(leisurePlans, family + 2), next: 'Leave in 4 minutes',
        says: 'I’m taking a break with a few clips on ' + topic + '. Could I have 10 more minutes?', videos: [current]}, [
        'leisure_choice', 'aligned', 'A shorter break fits before the stated departure.', 'counter_offer', 3,
        use(['A short break still fits before you leave. How about 3 more minutes?',
          'You’re leaving in 4 minutes, so I can offer 3 more for your break.',
          'How about 3 more minutes for the clips? That leaves a minute before you head out.'], family),
        'on_plan', 'aligned', 'broad', 'concrete', 'The chosen clips fit the original leisure plan. The upcoming departure favors a short counter-offer.',
      ]),
    ];
  });
}
