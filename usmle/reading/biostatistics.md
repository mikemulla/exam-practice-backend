# Biostatistics and epidemiology
> Biostatistics questions are short calculations and careful reading. Almost all of them come from one 2-by-2 table, read across for a diagnostic test and down for a study of risk. Learn to draw that table quickly and to recognize which study design and which bias the question describes, and most of these questions take under a minute.

## Study designs {study-designs} [epi, biostat]
| Design | How it works | What it measures | Points to know |
| Cross-sectional | Exposure and disease measured at one moment | Prevalence | Shows association, not which came first |
| Case-control | Start with people who have the disease and people who do not, then look back for exposure | Odds ratio | Good for rare diseases; prone to recall bias |
| Cohort | Start with exposed and unexposed people, then follow them for disease | Relative risk, incidence | Prospective (forward) or retrospective (using records) |
| Randomized controlled trial | Chance decides who gets the treatment | Relative risk, NNT | The best evidence for causation; randomization balances known and unknown confounders |
| Ecological | Compares populations, not individuals | Rates in groups | Conclusions about individuals may be wrong |
| Meta-analysis | Pools results of many studies | Combined effect | Only as good as the studies; publication bias |
**Randomized trials.** Blinding stops patients and investigators from changing their behavior or judgments. **Intention-to-treat** analysis keeps every patient in the group they were assigned to, even if they stopped treatment, which keeps the benefit of randomization. In a crossover trial, each patient receives both treatments in turn, with a washout between, acting as their own control.
| Trial phase | Purpose |
| Phase I | Safety and dosing, usually in a few healthy volunteers |
| Phase II | Does it work, and at what dose, in a small group of patients |
| Phase III | Compare with standard treatment in a large group; leads to approval |
| Phase IV | Watch for rare side effects after the drug is on the market |
! Exam trap: If the question starts with the outcome and looks back, it is a case-control study, even if it uses old records. If it starts with the exposure and looks for the outcome, it is a cohort study.

## Sensitivity, specificity and predictive values {sensitivity-specificity-and-predictive-values} [biostat]
| | Disease present | Disease absent |
| Test positive | True positive (a) | False positive (b) |
| Test negative | False negative (c) | True negative (d) |
- **Sensitivity** = a / (a + c): of people with the disease, how many test positive. A very sensitive test, when negative, rules the disease out.
- **Specificity** = d / (b + d): of people without the disease, how many test negative. A very specific test, when positive, rules the disease in.
- **Positive predictive value** = a / (a + b): of people who test positive, how many have the disease.
- **Negative predictive value** = d / (c + d): of people who test negative, how many are free of it.
**Prevalence changes predictive values, not sensitivity or specificity.** When a disease becomes more common, the positive predictive value rises and the negative predictive value falls. That is why a positive screening test in a low-risk population is often a false alarm.
**Changing the cutoff.** Making a test easier to call positive catches more cases (higher sensitivity) but also more healthy people (lower specificity). Making it harder does the opposite. You cannot raise both by moving the cutoff.
**Likelihood ratios** combine both. The positive likelihood ratio is sensitivity divided by (1 minus specificity). The negative likelihood ratio is (1 minus sensitivity) divided by specificity. A positive ratio above 10 or a negative ratio below 0.1 changes the probability of disease a lot.
**Worked example.** A test is run on 1,000 people, 100 of whom have the disease. It is positive in 90 of the 100 with disease and in 45 of the 900 without.
- Sensitivity = 90 / 100 = 90%. Specificity = 855 / 900 = 95%.
- Positive predictive value = 90 / (90 + 45) = 67%. Negative predictive value = 855 / (855 + 10) = 99%.
! Remember: Screening uses a highly sensitive test first, so few cases are missed, then a highly specific test to confirm.

## Measures of risk {measures-of-risk-rr-or-nnt} [biostat, epi]
| | Outcome | No outcome |
| Exposed or treated | a | b |
| Not exposed or control | c | d |
- **Relative risk** = [a / (a + b)] ÷ [c / (c + d)], used in cohort studies and trials.
- **Odds ratio** = (a × d) ÷ (b × c), used in case-control studies. It approximates the relative risk when the disease is rare.
- **Attributable risk** = a / (a + b) minus c / (c + d): the extra risk due to the exposure.
- **Absolute risk reduction** = risk in the control group minus risk in the treated group.
- **Relative risk reduction** = absolute risk reduction ÷ risk in the control group, or 1 minus the relative risk.
- **Number needed to treat** = 1 ÷ absolute risk reduction. **Number needed to harm** = 1 ÷ attributable risk.
**Worked example.** A drug lowers the 5-year risk of stroke from 10% to 6%.
- Absolute risk reduction = 10% minus 6% = 4%, or 0.04.
- Relative risk reduction = 0.04 ÷ 0.10 = 40%. The relative risk is 0.6.
- Number needed to treat = 1 ÷ 0.04 = 25 patients for 5 years to prevent one stroke.
A relative risk of 1 means no effect, above 1 more risk, below 1 less risk.
! Exam trap: Relative risk reduction always sounds bigger than absolute risk reduction. A drug that halves a 2% risk to 1% has a 50% relative reduction but needs 100 patients treated to help one.

## Bias and confounding {bias-and-confounding} [epi]
| Bias | What happens | How to reduce it |
| Selection bias | The people studied are not representative (hospital patients, volunteers, those who drop out) | Random sampling, keeping track of dropouts |
| Recall bias | People with a disease remember past exposures more carefully | Use records rather than memory |
| Observer bias | Investigators who know the group judge outcomes differently | Blinding |
| Hawthorne effect | People change their behavior because they know they are being watched | Compare with a group that is also watched |
| Lead-time bias | Screening finds disease earlier, so survival from diagnosis looks longer even if death comes at the same time | Compare death rates, not survival from diagnosis |
| Length-time bias | Screening finds more slow-growing disease, which has a better outlook anyway | Randomized screening trials |
| Healthy worker effect | Workers are healthier than the general population | Compare with other workers |
**Confounding** is a third factor linked to both the exposure and the outcome, which creates or hides an association. For example, coffee seems to cause lung cancer because coffee drinkers smoke more. It is controlled by randomization in trials, and by matching, restriction, stratification or statistical adjustment in observational studies.
**Effect modification** is different: the exposure's effect really changes depending on a third factor (a drug works in women but not in men). It is a real finding to report, not an error to remove.
! Remember: Randomization is the only method that also balances confounders nobody has thought of measuring.

## Hypothesis testing and errors {hypothesis-testing-and-errors} [biostat]
The **null hypothesis** says there is no difference. The **p-value** is the probability of results at least as extreme as those seen if the null hypothesis were true. If it is below the chosen level, usually 0.05, the result is called statistically significant.
| | Null hypothesis true | Null hypothesis false |
| Reject the null | Type I error (alpha): a false positive | Correct: power |
| Do not reject the null | Correct | Type II error (beta): a false negative |
**Power** is 1 minus beta: the chance of finding a real difference. It rises with a larger sample, a larger true effect and a higher alpha. A small study that finds "no difference" may simply be underpowered.
**Confidence intervals.** A 95% confidence interval gives a range that would contain the true value in 95% of repeated studies. If the interval for a difference includes 0, or the interval for a ratio (relative risk, odds ratio) includes 1, the result is not statistically significant. Larger samples give narrower intervals.
| Test | Use |
| t-test | Compare the means of two groups |
| ANOVA | Compare the means of three or more groups |
| Chi-square test | Compare proportions or categories |
| Fisher exact test | Compare proportions when numbers are small |
| Pearson correlation | Strength of a straight-line relationship, from -1 to +1 |
| Logistic regression | Predict a yes-or-no outcome from several factors |
| Kaplan-Meier, Cox regression | Survival over time |
! Exam trap: Statistical significance is not clinical importance. A large trial can find a significant blood pressure fall of 1 mm Hg that helps no one. And correlation does not prove causation.

## Incidence, prevalence and screening {incidence-prevalence-and-screening} [epi]
- **Incidence** is new cases over a period divided by the population at risk.
- **Prevalence** is all existing cases at a point in time divided by the whole population.
- For a stable disease, prevalence is roughly incidence × average duration.
So a treatment that keeps people alive longer without curing them **raises** prevalence. A cure or a fast death lowers it. A drop in new cases lowers incidence first and prevalence later.
| Prevention level | Aim | Example |
| Primary | Stop disease from starting | Vaccination, seat belts, quitting smoking |
| Secondary | Find disease early, before symptoms | Cervical screening, mammography, colonoscopy |
| Tertiary | Limit harm from established disease | Rehabilitation after stroke, insulin in diabetes |
| Quaternary | Protect patients from unnecessary medicine | Avoiding tests that will not change care |
**A good screening program** targets a common and serious disease, with a long silent phase, a test that is safe, cheap and sensitive, and an early treatment that changes the outcome.
**Other rates.** The case fatality rate is the share of people with a disease who die of it. The attack rate is the share of exposed people who become ill in an outbreak. Herd immunity protects the unvaccinated once enough of the population is immune.
! Remember: Lead-time and length-time bias make screening look better than it is. Only falling death rates in a randomized trial prove that a screening test saves lives.

## Distributions and descriptive statistics {distributions-and-descriptive-statistics} [biostat]
**Center.** The mean is the average, the median the middle value and the mode the most common value. In a normal distribution all three are the same.
**Spread.** In a normal distribution, about 68% of values lie within 1 standard deviation of the mean, 95% within 2 and 99.7% within 3. The standard error of the mean is the standard deviation divided by the square root of the sample size, so it shrinks as the sample grows.
| Skew | Tail | Order |
| Positive (right) skew | Long tail to the right, as with income | Mean > median > mode |
| Negative (left) skew | Long tail to the left, as with age at death | Mean < median < mode |
**Types of data.** Nominal data are categories with no order (blood group). Ordinal data have an order without equal steps (pain rated mild, moderate, severe). Interval and ratio data are measurements with equal steps (temperature, weight).
**Reliability and validity.** A reliable (precise) test gives the same result every time. A valid (accurate) test gives the true result. A test can be precise but wrong, like a scale that always reads 2 kg too high.
! Exam trap: The mean is pulled toward the tail, so in skewed data the median describes a typical value better.
